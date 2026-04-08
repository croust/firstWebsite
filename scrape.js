// Use globally installed playwright if available (CI/sandbox), otherwise local
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (_) {
  ({ chromium } = require('/opt/node22/lib/node_modules/playwright'));
}
const fs = require('fs');
const path = require('path');

const TARGET_URL = 'https://voltade.com/assessment';

async function extractStepContent(page) {
  return await page.evaluate(() => {
    const result = {
      title: null,
      subtitle: null,
      questions: [],
      rawText: null,
    };

    // Try common heading selectors
    const headingSelectors = ['h1', 'h2', 'h3', '[class*="title"]', '[class*="heading"]', '[class*="question"]'];
    for (const sel of headingSelectors) {
      const el = document.querySelector(sel);
      if (el && el.innerText.trim()) {
        result.title = el.innerText.trim();
        break;
      }
    }

    // Subtitle / description
    const descSelectors = ['p', '[class*="description"]', '[class*="subtitle"]', '[class*="hint"]'];
    for (const sel of descSelectors) {
      const el = document.querySelector(sel);
      if (el && el.innerText.trim()) {
        result.subtitle = el.innerText.trim();
        break;
      }
    }

    // Generic option/answer extraction
    const optionSelectors = [
      'input[type="radio"]',
      'input[type="checkbox"]',
      '[role="radio"]',
      '[role="checkbox"]',
      '[class*="option"]',
      '[class*="choice"]',
      '[class*="answer"]',
      'button:not([class*="nav"]):not([class*="next"]):not([class*="back"]):not([class*="submit"])',
      'li',
    ];

    const seenTexts = new Set();
    for (const sel of optionSelectors) {
      const elements = document.querySelectorAll(sel);
      elements.forEach(el => {
        // For inputs, look at label
        let text = '';
        if (el.tagName === 'INPUT') {
          const id = el.id;
          const label = id ? document.querySelector(`label[for="${id}"]`) : null;
          text = label ? label.innerText.trim() : (el.value || '');
          if (!text) {
            // Try parent label
            const parentLabel = el.closest('label');
            if (parentLabel) text = parentLabel.innerText.trim();
          }
        } else {
          text = el.innerText.trim();
        }

        if (text && text.length > 1 && text.length < 500 && !seenTexts.has(text)) {
          seenTexts.add(text);
          result.questions.push({
            type: el.tagName.toLowerCase() === 'input' ? el.type : 'option',
            text,
            value: el.value || null,
            checked: el.checked || false,
          });
        }
      });
      if (result.questions.length > 0) break;
    }

    // Fallback: grab all visible text
    result.rawText = document.body.innerText.trim().substring(0, 3000);
    return result;
  });
}

async function getNavigationButtons(page) {
  return await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"], a[href]'));
    return buttons
      .filter(b => b.offsetParent !== null) // visible only
      .map(b => ({
        text: b.innerText.trim(),
        tag: b.tagName.toLowerCase(),
        type: b.type || null,
        disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
      }))
      .filter(b => b.text.length > 0);
  });
}

async function clickOptionAndCapture(page, optionIndex, stepData) {
  // Click radio/button options to reveal sub-questions or conditional content
  const options = await page.$$(
    'input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [class*="option"], [class*="choice"]'
  );
  if (optionIndex < options.length) {
    try {
      await options[optionIndex].click({ timeout: 2000 });
      await page.waitForTimeout(500);
    } catch (_) {}
  }
}

async function scrapeAssessment() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
  });

  // Mask automation signals
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });

  const page = await context.newPage();
  const allSteps = [];

  console.log(`Navigating to ${TARGET_URL} ...`);

  try {
    const response = await page.goto(TARGET_URL, {
      waitUntil: 'networkidle',
      timeout: 30000,
    });

    console.log(`HTTP status: ${response ? response.status() : 'unknown'}`);

    // Wait for meaningful content
    await page.waitForTimeout(2000);

    // Save initial screenshot
    await page.screenshot({ path: 'assessment-screenshot-0.png', fullPage: true });
    console.log('Screenshot saved: assessment-screenshot-0.png');

    let stepNumber = 0;
    let maxSteps = 30;

    while (stepNumber < maxSteps) {
      console.log(`\n--- Step ${stepNumber + 1} ---`);

      // Wait for any dynamic content
      await page.waitForTimeout(1000);

      const content = await extractStepContent(page);
      const navButtons = await getNavigationButtons(page);

      const stepData = {
        step: stepNumber + 1,
        url: page.url(),
        title: content.title,
        subtitle: content.subtitle,
        options: content.questions,
        navigationButtons: navButtons,
        rawText: content.rawText,
      };

      console.log(`Title: ${content.title}`);
      console.log(`Options found: ${content.questions.length}`);
      console.log(`Nav buttons: ${navButtons.map(b => b.text).join(', ')}`);

      // Save screenshot per step
      await page.screenshot({
        path: `assessment-screenshot-${stepNumber + 1}.png`,
        fullPage: true,
      });

      allSteps.push(stepData);

      // Find a "Next" or "Continue" or "Submit" button
      const nextBtn = navButtons.find(b =>
        /next|continue|proceed|submit|start|begin|go|ok|yes/i.test(b.text) && !b.disabled
      );

      if (!nextBtn) {
        console.log('No more navigation buttons found. Assessment complete.');
        break;
      }

      // Try clicking first available option before navigating (to avoid "required field" blocks)
      const hasOptions = content.questions.length > 0;
      if (hasOptions) {
        await clickOptionAndCapture(page, 0, stepData);
        await page.waitForTimeout(300);
      }

      // Click the next button
      console.log(`Clicking: "${nextBtn.text}"`);
      try {
        await page.click(
          `button:has-text("${nextBtn.text}"), [role="button"]:has-text("${nextBtn.text}")`,
          { timeout: 5000 }
        );
        await page.waitForTimeout(1500);

        // Check if URL changed or content changed
        const newContent = await extractStepContent(page);
        if (
          newContent.rawText === content.rawText &&
          page.url() === stepData.url &&
          stepNumber > 0
        ) {
          console.log('Content unchanged after click — likely end of assessment.');
          break;
        }
      } catch (err) {
        console.log(`Click failed: ${err.message}`);
        break;
      }

      stepNumber++;
    }
  } catch (err) {
    console.error('Error during scraping:', err.message);

    // Save error screenshot
    try {
      await page.screenshot({ path: 'assessment-error.png', fullPage: true });
      const rawText = await page.evaluate(() => document.body.innerText.trim().substring(0, 5000));
      allSteps.push({ step: 'error', error: err.message, rawText });
    } catch (_) {}
  }

  await browser.close();
  return allSteps;
}

function buildHtmlSummary(steps) {
  const stepsHtml = steps
    .map(step => {
      if (step.error) {
        return `<section class="step error">
          <h2>Error</h2>
          <p>${step.error}</p>
          <pre>${step.rawText || ''}</pre>
        </section>`;
      }

      const optionsHtml =
        step.options.length > 0
          ? `<ul>${step.options.map(o => `<li><strong>[${o.type}]</strong> ${o.text}</li>`).join('\n')}</ul>`
          : '<p><em>No structured options detected — see raw text below.</em></p>';

      const rawHtml = step.rawText
        ? `<details><summary>Raw page text</summary><pre>${step.rawText.replace(/</g, '&lt;')}</pre></details>`
        : '';

      return `<section class="step">
        <h2>Step ${step.step}${step.title ? ': ' + step.title : ''}</h2>
        ${step.subtitle ? `<p class="subtitle">${step.subtitle}</p>` : ''}
        <p class="url">URL: <a href="${step.url}">${step.url}</a></p>
        <h3>Options / Questions</h3>
        ${optionsHtml}
        <h3>Navigation Buttons</h3>
        <ul>${(step.navigationButtons || []).map(b => `<li>${b.text} (${b.tag}${b.disabled ? ', disabled' : ''})</li>`).join('\n')}</ul>
        ${rawHtml}
      </section>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Voltade Assessment — Scraped Content</title>
  <style>
    body { font-family: sans-serif; max-width: 900px; margin: 2rem auto; padding: 0 1rem; color: #222; }
    h1 { border-bottom: 2px solid #333; padding-bottom: .5rem; }
    .step { border: 1px solid #ddd; border-radius: 8px; padding: 1.5rem; margin-bottom: 2rem; background: #fafafa; }
    .step.error { border-color: #e55; background: #fff5f5; }
    .step h2 { margin-top: 0; color: #1a1a6e; }
    .subtitle { color: #555; font-style: italic; }
    .url { font-size: .85rem; color: #888; }
    ul { line-height: 1.8; }
    pre { background: #f0f0f0; padding: 1rem; overflow-x: auto; font-size: .8rem; white-space: pre-wrap; }
    details summary { cursor: pointer; color: #555; }
  </style>
</head>
<body>
  <h1>Voltade Assessment — Scraped Content</h1>
  <p>Source: <a href="https://voltade.com/assessment">https://voltade.com/assessment</a></p>
  <p>Scraped: ${new Date().toISOString()}</p>
  <p>Total steps captured: ${steps.filter(s => !s.error).length}</p>
  ${stepsHtml}
</body>
</html>`;
}

(async () => {
  console.log('Starting Voltade assessment scraper...\n');
  const steps = await scrapeAssessment();

  // Save JSON
  const jsonPath = path.join(__dirname, 'assessment-data.json');
  fs.writeFileSync(jsonPath, JSON.stringify(steps, null, 2));
  console.log(`\nJSON saved: ${jsonPath}`);

  // Save HTML summary
  const htmlPath = path.join(__dirname, 'assessment-summary.html');
  fs.writeFileSync(htmlPath, buildHtmlSummary(steps));
  console.log(`HTML summary saved: ${htmlPath}`);

  console.log(`\nDone. ${steps.length} step(s) captured.`);
})();
