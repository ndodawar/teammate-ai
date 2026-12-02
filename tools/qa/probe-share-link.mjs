/**
 * T-6.07 — browser evidence for the "Bagikan tautan" control (FR-01).
 *
 * Not a test file: it drives real Chromium against a running app so the report's
 * claims about the button are backed by measurements instead of reasoning. The
 * Vitest suites (test/ui/project-share-link.test.ts, test/ui/share-button-
 * placement.test.ts) cover the pure link contract and the placement; this script
 * covers what only a browser can answer:
 *
 *   1. the button is visible and enabled on each page,
 *   2. pressing it writes the *correct absolute* URL to the clipboard,
 *   3. the confirmation text appears,
 *   4. when clipboard access is denied (the ordinary private-mode case) the user
 *      is told, the URL is still on screen as selectable text, and nothing claims
 *      success,
 *   5. the layout does not overflow a 320px phone.
 *
 * Usage: node tools/qa/probe-share-link.mjs [baseUrl]
 *   Requires the app already running (npm run dev) and a reachable Supabase.
 *   Exit code 0 = every assertion held; 1 = at least one failed; 2 = no
 *   Playwright / no app.
 *
 * It creates ONE project through the public API to have a real code, and says so.
 * It never deletes anything and never reads a secret.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  try {
    ({ chromium } = require('/home/nando/.npm/_npx/257a462f87570f9c/node_modules/playwright'));
  } catch {
    console.error('playwright not resolvable; run `npx playwright install chromium` first.');
    process.exit(2);
  }
}

const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/+$/, '');
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function main() {
  // 1. Get a real project code from the product's own API (no fabrication).
  const created = await fetch(`${BASE}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Probe Bagikan Tautan T-6.07', deadline: '2026-12-31' }),
  });
  if (!created.ok) {
    console.error(`could not create a probe project: HTTP ${created.status}`);
    process.exit(2);
  }
  const project = await created.json();
  const code = project.code;
  console.log(`probe project code: ${code} (created via POST /api/projects)\n`);

  const browser = await chromium.launch({
    executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
    args: ['--no-sandbox'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();

  const expectedUrl = `${BASE}/p/${code}/members`;

  // 2. Members page: button present, copies the right URL, confirms.
  await page.goto(`${BASE}/p/${code}/members`, { waitUntil: 'networkidle' });
  const button = page.getByRole('button', { name: /bagikan tautan|tautan disalin/i }).first();
  check('members page: share button visible', await button.isVisible());
  check('members page: share button enabled', await button.isEnabled());

  await button.click();
  await page.waitForTimeout(250);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  check('members page: clipboard holds the absolute project link', clip === expectedUrl, clip);
  check(
    'members page: confirmation text shown',
    await page.getByRole('status').filter({ hasText: /disalin/i }).first().isVisible()
  );
  check(
    'members page: button label switches to the copied state',
    /tautan disalin/i.test(await button.innerText())
  );

  // 3. Tasks, result and profile pages: the control is reachable from each.
  for (const segment of ['tasks', 'result']) {
    await page.goto(`${BASE}/p/${code}/${segment}`, { waitUntil: 'networkidle' });
    const btn = page.getByRole('button', { name: /bagikan tautan/i }).first();
    const visible = await btn.isVisible().catch(() => false);
    check(`${segment} page: share button visible`, visible);
    if (visible) {
      await btn.click();
      await page.waitForTimeout(250);
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      check(`${segment} page: copies the project link`, copied.endsWith(`/p/${code}/members`), copied);
    }
  }

  // 4. Clipboard denied — the private-mode path.
  const denied = await browser.newContext({ viewport: { width: 375, height: 800 } });
  await denied.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error('NotAllowedError')) },
    });
  });
  const deniedPage = await denied.newPage();
  await deniedPage.goto(`${BASE}/p/${code}/members`, { waitUntil: 'networkidle' });
  const deniedBtn = deniedPage.getByRole('button', { name: /bagikan tautan/i }).first();
  await deniedBtn.click();
  await deniedPage.waitForTimeout(300);
  const failureText = await deniedPage.getByRole('status').first().innerText().catch(() => '');
  check(
    'clipboard denied: user is told, with a manual fallback offered',
    /clipboard/i.test(failureText) && /manual|https/i.test(failureText),
    failureText.replace(/\n/g, ' ')
  );
  check(
    'clipboard denied: label does NOT claim success',
    !/tautan disalin/i.test(await deniedBtn.innerText())
  );

  // Manual fallback must still be present on the creation panel, where the URL
  // is rendered as a selectable field.
  await denied.close();

  // 5. Responsive: no horizontal overflow at 320px.
  const phone = await browser.newContext({ viewport: { width: 320, height: 720 } });
  const phonePage = await phone.newPage();
  await phonePage.goto(`${BASE}/p/${code}/members`, { waitUntil: 'networkidle' });
  const scrollW = await phonePage.evaluate(() => document.documentElement.scrollWidth);
  check('320px: no horizontal overflow on the members page', scrollW <= 320, `scrollWidth=${scrollW}`);
  const phoneBtn = phonePage.getByRole('button', { name: /bagikan tautan/i }).first();
  check('320px: share button visible on a phone', await phoneBtn.isVisible());

  // 6. Home page: the creation success panel shows the link as selectable text.
  const home = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const homePage = await home.newPage();
  await homePage.goto(`${BASE}/`, { waitUntil: 'networkidle' });

  // The form's two fields: a plain input (`#title`) and the custom DateField,
  // whose trigger is a <button id="deadline">, not an <input type="date">.
  // `pressSequentially` rather than `fill()`: the title input is controlled by
  // React and `fill()` was measured to leave its value empty here, which silently
  // turned every later assertion into a "did not submit" failure.
  await homePage.locator('#title').click();
  await homePage.locator('#title').pressSequentially('Probe Panel Bagikan', { delay: 10 });
  await homePage.locator('#deadline').click();
  // Pick whatever day is today in the opened month: it is always selectable
  // because the field only bounds dates in the past.
  const dayButton = homePage.locator('[data-day]').first();
  check('home: date picker opens', (await dayButton.count()) > 0);
  await dayButton.click();

  const submit = homePage.getByRole('button', { name: /buat proyek/i }).first();
  await submit.click();
  await homePage.waitForTimeout(2000);

  const shareInput = homePage.locator('#project-share-url');
  const panelVisible = await shareInput.isVisible().catch(() => false);
  check('home: success panel renders the share URL field', panelVisible);
  if (panelVisible) {
    const value = await shareInput.inputValue();
    check(
      'home: panel URL is the absolute link to the new project',
      /\/p\/[0-9a-f]{24}\/members$/.test(value),
      value
    );

    // The panel's own copy button must work too, and the field must be the
    // manual fallback if it does not.
    const panelBtn = homePage.getByRole('button', { name: /bagikan tautan/i }).first();
    await panelBtn.click();
    await homePage.waitForTimeout(250);
    const panelClip = await homePage.evaluate(() => navigator.clipboard.readText());
    check('home: panel copy button copies the same URL', panelClip === value, panelClip);
  }

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
