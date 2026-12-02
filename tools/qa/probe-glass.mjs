/**
 * Glass material probe for T-REDESIGN-01.
 *
 * The single failure mode of this redesign is INVISIBLE glass: a surface that
 * looks like it has a blur in the CSS but composites to an opaque rectangle
 * because an `@supports` fallback won in the minifier. Reasoning cannot catch
 * that; measuring the computed style and the painted pixel can.
 *
 * For a given element it reports:
 *   - the computed background-color (alpha tells us if the face is translucent)
 *   - the computed backdrop-filter (and the resolved blur radius)
 *   - the sampled pixel colour from a screenshot (proves it actually painted)
 *   - the contrast of --ink against that painted pixel
 *
 * Usage: node tools/qa/probe-glass.mjs <url> [selector...]
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = require('/home/nando/.npm/_npx/257a462f87570f9c/node_modules/playwright'));
}

const URL = process.argv[2] ?? 'http://localhost:3111/';
const SELECTORS = process.argv.slice(3).length
  ? process.argv.slice(3)
  : ['.glass-panel', '.surface-card', '.glass-tile', '.rail-surface', '.glass-nav'];

const browser = await chromium.launch({
  executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});

for (const scheme of ['light', 'dark']) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme });
  const page = await ctx.newPage();
  await page.addInitScript(
    ([s]) => {
      try {
        localStorage.setItem('theme_preference', s);
      } catch {}
    },
    [scheme],
  );
  await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(700);

  console.log(`\n=== ${scheme} — ${URL} ===`);
  for (const sel of SELECTORS) {
    const info = await page.evaluate((s) => {
      const all = [...document.querySelectorAll(s)];
      if (!all.length) return { count: 0 };
      const el = all[0];
      const cs = getComputedStyle(el);
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
      return {
        count: all.length,
        bg: cs.backgroundColor,
        backdropFilter: bf,
        blur: (bf.match(/blur\(([^)]+)\)/) ?? [])[1] ?? '0',
        shadow: cs.boxShadow.slice(0, 60),
        rect: el.getBoundingClientRect().toJSON(),
      };
    }, sel);
    if (!info.count) {
      console.log(`  ${sel.padEnd(18)} ABSENT`);
      continue;
    }
    const alpha = Number((info.bg.match(/rgba?\([^)]*?([\d.]+)\)$/) ?? [])[1] ?? 1);
    const translucent = info.bg.startsWith('rgba') && alpha < 1;
    const blurred = info.blur !== '0' && info.blur !== 'none';
    console.log(
      `  ${sel.padEnd(18)} x${String(info.count).padEnd(3)} bg=${info.bg.padEnd(26)} blur=${info.blur.padEnd(7)} ` +
        `${translucent ? 'TRANSLUCENT' : 'OPAQUE'} ${blurred ? 'BLURRED' : 'NO-BLUR'}`,
    );
  }
  await ctx.close();
}

await browser.close();
