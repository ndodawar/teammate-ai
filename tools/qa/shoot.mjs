/**
 * Visual QA harness for T-REDESIGN-01.
 *
 * Not a test file (it never runs under vitest): a script that drives real
 * Chromium so "desktop / tablet / mobile, light / dark" claims are backed by
 * pixels instead of reasoning. Output goes to `.qa/<label>/`.
 *
 * Usage:  node tools/qa/shoot.mjs <label> [routes...]
 *   routes default to the product's real routes.
 *
 * The project code for workspace routes needs real data; when none is supplied
 * the script probes `/api/projects` and uses the first project it finds, or
 * skips workspace routes and says so (it never fabricates a code).
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

/*
 * `playwright` is a QA-only tool, not a project dependency: the product does not
 * ship it, and adding 200MB of browser tooling to `package.json` for screenshots
 * would change the app's install surface. It is resolved from the npx cache that
 * `npx playwright` populated, so this script works without touching the manifest.
 * When it is absent the script says so and exits non-zero rather than silently
 * skipping the visual check.
 */
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  const fallback = '/home/nando/.npm/_npx/257a462f87570f9c/node_modules/playwright';
  try {
    ({ chromium } = require(fallback));
  } catch {
    console.error(
      'playwright not resolvable. Run `npx playwright install chromium` then re-run, ' +
        'or set NODE_PATH to a playwright install.',
    );
    process.exit(2);
  }
}

const LABEL = process.argv[2] ?? 'run';
const BASE = process.env.QA_BASE ?? 'http://localhost:3111';
const OUT = path.join(process.cwd(), '.qa', LABEL);

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'tablet', width: 834, height: 1112 },
  { name: 'mobile', width: 390, height: 844 },
];

const EXPLICIT = process.argv.slice(3);

async function resolveRoutes() {
  const publicRoutes = ['/', '/how-it-works'];
  let code = process.env.QA_CODE ?? null;
  if (!code) {
    try {
      const res = await fetch(`${BASE}/api/projects`);
      const json = await res.json();
      const list = Array.isArray(json) ? json : (json.projects ?? json.data ?? []);
      code = list[0]?.code ?? null;
    } catch {
      code = null;
    }
  }
  if (!code) return { routes: publicRoutes, code: null, note: 'no project code found' };
  return {
    routes: [
      ...publicRoutes,
      `/p/${code}/tasks`,
      `/p/${code}/members`,
      `/p/${code}/result`,
    ],
    code,
    note: null,
  };
}

function slug(route) {
  return route === '/' ? 'home' : route.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-');
}

// `code` is used inside resolveRoutes to build the paths; the caller only needs
// the finished route list and the note, so it is not destructured here.
const resolved = EXPLICIT.length
  ? { routes: EXPLICIT, note: 'explicit' }
  : await resolveRoutes();
const { routes, note } = resolved;

if (note) console.log(`note: ${note}`);

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({
  // The npx-cached playwright (1.65) pairs with chromium-1255; the headless
  // shell build it looks for by default is a different revision. Launching the
  // full chromium in new-headless mode is the same engine and needs no second
  // download.
  channel: undefined,
  executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const report = [];

for (const vp of VIEWPORTS) {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      colorScheme: scheme,
      deviceScaleFactor: 1,
    });
    const page = await ctx.newPage();

    // Seed the product's own theme contract before the app reads it. This is the
    // same key layout.tsx's THEME_INIT script reads, so the screenshots show the
    // real themed render rather than a forced class.
    await page.addInitScript(
      ([pref]) => {
        try {
          localStorage.setItem('theme_preference', pref);
        } catch {}
      },
      [scheme],
    );

    const consoleErrors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

    for (const route of routes) {
      // The workspace routes need a project that exists; a 404 renders the
      // not-found page, which would make the shot useless while looking fine.
      const resp = await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle', timeout: 60000 });
      await page.waitForTimeout(900); // let entrance motion settle

      // Walk the page once, then return to the top, before shooting full-page.
      // Without this, every scroll-reveal element below the fold is captured at
      // opacity 0 and a working page looks like it has blank panels. Measured on
      // /how-it-works: 4 of 13 reveal items were invisible without the walk and 0
      // with it. A screenshot tool that lies about the page is worse than none.
      await page.evaluate(async () => {
        for (let y = 0; y < document.documentElement.scrollHeight; y += 400) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 60));
        }
        window.scrollTo(0, 0);
        await new Promise((r) => setTimeout(r, 500));
      });
      await page.waitForTimeout(300);

      const status = resp?.status() ?? 0;
      const name = `${vp.name}-${scheme}-${slug(route)}.png`;
      await page.screenshot({ path: path.join(OUT, name), fullPage: true });

      // Horizontal overflow is a hard gate (antislop R-03), so measure it here
      // instead of eyeballing a screenshot.
      const metrics = await page.evaluate(() => {
        const de = document.documentElement;
        const overflowing = [];
        if (de.scrollWidth > de.clientWidth + 1) {
          for (const el of document.querySelectorAll('body *')) {
            const r = el.getBoundingClientRect();
            if (r.right > de.clientWidth + 1 && r.width > 8) {
              overflowing.push({
                tag: el.tagName.toLowerCase(),
                cls: String(el.className).slice(0, 70),
                right: Math.round(r.right),
              });
            }
          }
        }
        return {
          scrollWidth: de.scrollWidth,
          clientWidth: de.clientWidth,
          overflowing: overflowing.slice(0, 5),
        };
      });

      report.push({ vp: vp.name, scheme, route, status, name, ...metrics });
    }
    await ctx.close();
  }
}

await browser.close();

// Summary table
const pad = (s, n) => String(s).padEnd(n);
console.log(`\n${pad('route', 26)}${pad('vp', 9)}${pad('theme', 7)}${pad('http', 6)}overflow`);
for (const r of report) {
  const overflow = r.scrollWidth > r.clientWidth + 1 ? `YES ${r.scrollWidth}>${r.clientWidth}` : 'no';
  console.log(`${pad(r.route, 26)}${pad(r.vp, 9)}${pad(r.scheme, 7)}${pad(r.status, 6)}${overflow}`);
  if (r.overflowing.length) console.log(`    offenders: ${JSON.stringify(r.overflowing)}`);
}
console.log(`\nshots: ${OUT}`);
