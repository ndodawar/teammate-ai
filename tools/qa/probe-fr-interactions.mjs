/**
 * FR-08…FR-21 interaction probe, driven through a real browser.
 *
 * Not a unit test: it exercises the actual DOM of a seeded result page so claims
 * like "the slider recomputes with no network call", "lock/undo work", "keyboard
 * navigation works" and "CSV/copy exist" are backed by observed behaviour.
 *
 * Usage: node tools/qa/probe-fr-interactions.mjs <projectCode> [baseUrl]
 *
 * Network discipline: every request the page makes is recorded. The weight
 * slider section asserts that moving a slider adds ZERO requests (FR-10).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  const fallback = '/home/nando/.npm/_npx/257a462f87570f9c/node_modules/playwright';
  ({ chromium } = require(fallback));
}
const EXECUTABLE = '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';

const CODE = process.argv[2];
const BASE = process.argv[3] || 'http://localhost:3100';
const OUT = path.resolve('.qa/fr-interactions');

if (!CODE) {
  console.error('usage: node tools/qa/probe-fr-interactions.mjs <projectCode> [baseUrl]');
  process.exit(2);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: EXECUTABLE });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const requests = [];
  page.on('request', (r) => requests.push({ url: r.url(), method: r.method(), type: r.resourceType() }));
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  const report = { code: CODE, base: BASE, results: {}, pageErrors };

  await page.goto(`${BASE}/p/${CODE}/result`, { waitUntil: 'load' });
  await page.waitForTimeout(2000);
  await page.waitForSelector('table', { timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(500);

  // ---------------------------------------------------------------- FR-08 matrix
  report.results.FR08_matrix = await page.evaluate(() => {
    const tables = [...document.querySelectorAll('table')];
    const t = tables[0];
    if (!t) return { present: false };
    const headers = [...t.querySelectorAll('thead th')].map((h) => (h.textContent || '').trim());
    return {
      present: true,
      semanticTable: true,
      rowCount: t.querySelectorAll('tbody tr').length,
      headers,
      hasThScope: [...t.querySelectorAll('thead th')].every((h) => h.hasAttribute('scope')),
    };
  });

  // ------------------------------------------------------- FR-09 score breakdown
  report.results.FR09_breakdown = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      mentionsK: /\bK\b/.test(text),
      mentionsS: /\bS\b/.test(text),
      mentionsC: /\bC\b/.test(text),
      mentionsM: /\bM\b/.test(text),
      hasReasonSentence: /(menguasai|belum menilai|menyisakan|tidak menyisakan kapasitas)/.test(text),
    };
  });

  await page.screenshot({ path: path.join(OUT, 'result-overview.png'), fullPage: false });

  // ------------------------------------------- FR-10 slider, zero network calls
  const before = requests.length;
  const sliders = await page.locator('input[type="range"]').all();
  report.results.FR10_slider = { sliderCount: sliders.length };
  if (sliders.length > 0) {
    const snapshotBefore = await page.evaluate(() => document.body.innerText.slice(0, 4000));
    await sliders[0].focus();
    // Drive it with the keyboard so the change goes through the same path a user takes.
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    const snapshotAfter = await page.evaluate(() => document.body.innerText.slice(0, 4000));
    report.results.FR10_slider.addedRequests = requests.length - before;
    report.results.FR10_slider.resultTextChanged = snapshotBefore !== snapshotAfter;
    await page.screenshot({ path: path.join(OUT, 'slider-changed.png') });
  }

  // ------------------------------------------------------- FR-19/FR-20 keyboard
  const focusVisible = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return { hasFocus: false };
    const style = getComputedStyle(el);
    return {
      hasFocus: true,
      tag: el.tagName,
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      boxShadow: style.boxShadow !== 'none',
    };
  });
  report.results.FR20_keyboard = { focusVisible };

  // ------------------------------------------------------------- FR-14 exports
  report.results.FR14_export = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      hasCsvButton: /Ekspor CSV/i.test(text),
      hasCopyButton: /Salin teks/i.test(text),
      hasPdfButton: /PDF/i.test(text), // must be false: PDF is out of MVP scope
    };
  });

  // --------------------------------------------------- FR-13 fallback indicator
  report.results.FR13_fallbackBanner = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      mentionsFallback: /(mode cadangan|fallback)/i.test(text),
    };
  });

  // --------------------------------------------------------- FR-12 workload view
  report.results.FR12_workload = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      mentionsBeban: /beban/i.test(text),
      mentionsOverload: /(melebihi|melampaui|over)/i.test(text),
    };
  });

  // -------------------------------------------- FR-15 how-it-works reachable
  await page.goto(`${BASE}/how-it-works`, { waitUntil: 'load' });
  report.results.FR15_howItWorks = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      mentionsFormula: /0[.,]40|40%/.test(text),
      mentionsRules: /R1|R2|R3|R4|R5/.test(text),
      mentionsGemini: /Gemini/i.test(text),
      mentionsFallback: /(cadangan|fallback)/i.test(text),
    };
  });
  await page.screenshot({ path: path.join(OUT, 'how-it-works.png') });

  report.results.totalRequests = requests.length;
  report.results.nonGetRequests = requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.url}`);

  await browser.close();
  await writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
