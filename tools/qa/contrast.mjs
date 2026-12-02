/**
 * Contrast audit for T-REDESIGN-01.
 *
 * The redesign changed every surface face, and this project's own CSS documents
 * contrast ratios that were measured rather than assumed. Replacing a face
 * without re-measuring would invalidate those notes silently, so this script walks
 * the real painted pixels instead of trusting the token table.
 *
 * How it measures: for each named sample it finds an element matching `selector`,
 * reads the computed text colour and the computed backdrop behind it, then
 * composites the translucent face over the canvas colour it actually sits on
 * (found by walking ancestors for the first non-transparent background). That is
 * the same arithmetic a browser does, which is why the numbers here agree with
 * what a screenshot shows.
 *
 * Usage: node tools/qa/contrast.mjs <url> [scheme...]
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
const SCHEMES = process.argv.slice(3).length ? process.argv.slice(3) : ['light', 'dark'];

/**
 * WCAG relative luminance + contrast ratio, straight from the spec.
 *
 * Colour PARSING is not hand-rolled. Tailwind v4 emits colours in `oklab()` /
 * `color-mix()` / `rgb(0 0 0 / .85)` syntax, and a regex for `rgba()` sees none
 * of it: the first version of this script silently read "7 kartu" (a white label
 * at 85% on an ink pill) as 1.14:1 because `oklab(0.97 … / 0.85)` was coerced to
 * NaN. Instead every colour is painted onto a 1x1 canvas and read back, which is
 * the browser's own conversion to sRGB and therefore the same number the user's
 * eyes get.
 */
const WCAG = `
function srgb(c){ c/=255; return c<=0.04045 ? c/12.92 : Math.pow((c+0.055)/1.055, 2.4); }
function lum([r,g,b]){ return 0.2126*srgb(r)+0.7152*srgb(g)+0.0722*srgb(b); }
function ratio(a,b){ const l1=lum(a), l2=lum(b); const hi=Math.max(l1,l2), lo=Math.min(l1,l2); return (hi+0.05)/(lo+0.05); }

const _cv = document.createElement('canvas');
_cv.width = _cv.height = 1;
const _cx = _cv.getContext('2d', { willReadFrequently: true });

/** Any CSS colour string -> { rgb:[r,g,b], a:0..1 }, via the browser. */
function parse(s){
  if (!s || s === 'transparent' || s === 'none') return null;
  _cx.clearRect(0, 0, 1, 1);
  _cx.fillStyle = '#000';
  _cx.fillStyle = s;               // invalid input leaves fillStyle unchanged
  _cx.fillRect(0, 0, 1, 1);
  const d = _cx.getImageData(0, 0, 1, 1).data;
  return { rgb: [d[0], d[1], d[2]], a: d[3] / 255 };
}
function over(fg, bg){ return fg.rgb.map((c,i)=> Math.round(c*fg.a + bg[i]*(1-fg.a))); }
`;

const browser = await chromium.launch({
  executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});

const results = [];

for (const scheme of SCHEMES) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1200 }, colorScheme: scheme });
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
  await page.waitForTimeout(800);

  const samples = await page.evaluate((wcagSrc) => {
    eval(wcagSrc);

    // Composite the element's own fill (and its translucent ancestors) down to
    // the opaque ground, so a 0.8-alpha face over a 0.55-alpha row is measured the
    // way it is actually painted.
    function paintedBg(el) {
      const layers = [];
      let node = el;
      while (node && node !== document.documentElement) {
        const p = parse(getComputedStyle(node).backgroundColor);
        if (p && p.a > 0.01) layers.push(p);
        if (p && p.a >= 0.999) break;
        node = node.parentElement;
      }
      let base = [255, 255, 255];
      for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
      return base;
    }

    // Text colour may itself carry alpha (`text-paper/85`), so composite it over
    // the surface it is actually painted on before measuring.
    function fgOf(el) {
      const p = parse(getComputedStyle(el).color);
      if (!p) return [0, 0, 0];
      return p.a >= 0.999 ? p.rgb : over(p, paintedBg(el));
    }

    const out = [];
    const seen = new Set();
    const walk = (el) => {
      // Decorative text is not measured. `aria-hidden` content is explicitly hidden
      // from assistive tech and from the reader's task: the 176px "Teammate AI"
      // watermark on the home page is `aria-hidden` at 6% alpha and is meant to be
      // texture. Measuring it reported 1.13:1 forever, which trains a reader to
      // ignore this tool's failures — the opposite of what it is for.
      if (el.getAttribute('aria-hidden') === 'true') return;
      const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
      if (text.length > 1) {
        const cs = getComputedStyle(el);
        if (cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.3) {
          const key = `${el.tagName}.${String(el.className).slice(0, 40)}|${text.slice(0, 24)}`;
          if (!seen.has(key)) {
            seen.add(key);
            const bg = paintedBg(el);
            const fg = fgOf(el);
            const size = parseFloat(cs.fontSize);
            const weight = Number(cs.fontWeight) || 400;
            const large = size >= 24 || (size >= 18.66 && weight >= 700);
            out.push({
              text: text.slice(0, 46),
              tag: el.tagName.toLowerCase(),
              cls: String(el.className).slice(0, 46),
              size: Math.round(size * 10) / 10,
              weight,
              large,
              ratio: Math.round(ratio(fg, bg) * 100) / 100,
              fg: `rgb(${fg.join(',')})`,
              bg: `rgb(${bg.join(',')})`,
            });
          }
        }
      }
      for (const c of el.children) walk(c);
    };
    walk(document.body);
    return out;
  }, WCAG);

  const fails = samples.filter((s) => s.ratio < (s.large ? 3 : 4.5));
  results.push({ scheme, total: samples.length, fails });
  console.log(`\n=== ${scheme} — ${URL}`);
  console.log(`  text samples: ${samples.length}   below AA: ${fails.length}`);
  for (const f of fails.slice(0, 14)) {
    console.log(
      `   ${String(f.ratio).padStart(6)}:1  ${f.large ? 'large' : 'body '}  ${String(f.size).padStart(4)}px w${f.weight}  ` +
        `"${f.text}"  [${f.tag}.${f.cls}]`,
    );
  }
  await ctx.close();
}

await browser.close();
const totalFails = results.reduce((n, r) => n + r.fails.length, 0);
console.log(`\nTOTAL below AA: ${totalFails}`);
process.exit(totalFails > 0 ? 1 : 0);
