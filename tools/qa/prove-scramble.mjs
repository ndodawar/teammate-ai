/**
 * T-UI-EVIDENCE: prove the Text Scramble effect on "Komposisi Skor" with pixels.
 *
 * Not a unit test. This drives real Chromium against a real `next start` build and
 * samples the live DOM over time, so the claim "random characters are visibly
 * replaced by the real text" is backed by recorded frames rather than by reading
 * the component source.
 *
 * Usage: node tools/qa/prove-scramble.mjs [baseUrl]
 *
 * What it checks, one section per requirement:
 *   A  first entry, no scroll  -> characters differ from final, then converge
 *   B  reduced motion          -> final text immediately, no scramble
 *   C  scroll independence     -> cycle is over before the section is scrolled to
 *   D  internal nav / back / forward / refresh -> a new cycle each visit
 *   E  mobile 390px            -> no horizontal overflow, effect still runs
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/*
 * Same resolution strategy as `tools/qa/shoot.mjs`: playwright is a QA-only tool
 * that is deliberately NOT in package.json, so it is resolved from the npx cache
 * where `npx playwright` installed it.
 */
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  const fallback = '/home/nando/.npm/_npx/257a462f87570f9c/node_modules/playwright';
  try {
    ({ chromium } = require(fallback));
  } catch {
    console.error('playwright not resolvable. Run `npx playwright install chromium` first.');
    process.exit(2);
  }
}

const EXECUTABLE = '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';

const BASE = process.argv[2] || 'http://localhost:3100';
const OUT = path.resolve('.qa/scramble-evidence');

/** The section whose title and weights must scramble (FR-10 display). */
const SECTION = '#scoring';

/** Reads every scramble target's current glyphs plus the committed text. */
async function readTargets(page) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return { error: 'section missing' };
    // Every TextScramble instance renders aria-label (final) + textContent (live).
    const nodes = [...root.querySelectorAll('[aria-label]')].filter(
      (n) => n.getAttribute('data-scramble') || n.tagName === 'SPAN' || n.tagName === 'DIV'
    );
    return {
      items: nodes.map((n) => ({
        final: n.getAttribute('aria-label'),
        live: (n.textContent || '').trim(),
        tag: n.tagName,
      })),
      scrollY: window.scrollY,
      docWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  }, SECTION);
}

/** True when at least one target shows characters that are not its final text. */
function anyScrambling(snapshot) {
  return (snapshot.items || []).some(
    (i) => i.final && i.live && i.live !== i.final && /[#%?XZ0-9A-Z]/.test(i.live)
  );
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: EXECUTABLE });
  const report = { base: BASE, capturedAt: new Date().toISOString(), tests: {} };

  // ---------------------------------------------------------------- A. first entry
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'load' });

    // Sample immediately and repeatedly, WITHOUT scrolling: the animation is
    // lifecycle-driven, so it must already be running off-screen.
    const frames = [];
    let shotTaken = false;
    for (let i = 0; i < 26; i++) {
      const snap = await readTargets(page);
      frames.push({ t: i * 60, ...snap });
      if (!shotTaken && anyScrambling(snap)) {
        // Screenshot the section itself even though it is below the fold: this is
        // the "mid-scramble" evidence, captured without any scrolling.
        await page.locator(SECTION).screenshot({ path: path.join(OUT, 'A-mid-scramble.png') });
        shotTaken = true;
      }
      if (i === 0) await page.locator(SECTION).screenshot({ path: path.join(OUT, 'A-initial.png') });
      await page.waitForTimeout(60);
    }

    const sawScramble = frames.some(anyScrambling);
    const last = frames[frames.length - 1];
    const converged = (last.items || []).every((i) => !i.final || i.live === i.final);
    await page.locator(SECTION).screenshot({ path: path.join(OUT, 'A-final.png') });

    report.tests.A_firstEntryNoScroll = {
      sawScramble,
      convergedToFinal: converged,
      scrollYThroughout: [...new Set(frames.map((f) => f.scrollY))],
      sampleLive: frames.slice(0, 6).map((f) => (f.items || []).map((i) => i.live).join(' | ')),
      finalLive: (last.items || []).map((i) => i.live),
      finalAria: (last.items || []).map((i) => i.final),
    };
    await ctx.close();
  }

  // ------------------------------------------------------------- B. reduced motion
  {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
    });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'load' });
    const first = await readTargets(page);
    await page.waitForTimeout(400);
    const later = await readTargets(page);
    report.tests.B_reducedMotion = {
      // Under reduced motion nothing may ever differ from the final text.
      everScrambled: anyScrambling(first) || anyScrambling(later),
      allEqualFinal: (later.items || []).every((i) => !i.final || i.live === i.final),
      sample: (later.items || []).map((i) => i.live),
    };
    await page.locator(SECTION).screenshot({ path: path.join(OUT, 'B-reduced-motion.png') });
    await ctx.close();
  }

  // ------------------------------------------------------ C. scroll independence
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'load' });
    // Stay at the top well past the full cycle (longest delay 600+3*150 + 900 ≈ 2 s).
    await page.waitForTimeout(3500);
    const atTop = await readTargets(page);
    const scrambledAtTop = anyScrambling(atTop);
    // Now scroll: the animation must already be finished, not start here.
    await page.locator(SECTION).scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    const afterScroll = await readTargets(page);
    report.tests.C_scrollIndependence = {
      stillScramblingAfter3_5sAtTop: scrambledAtTop,
      finishedBeforeScroll: (atTop.items || []).every((i) => !i.final || i.live === i.final),
      afterScrollAlreadyFinal: (afterScroll.items || []).every((i) => !i.final || i.live === i.final),
      scrollYAtSample: afterScroll.scrollY,
    };
    await ctx.close();
  }

  // ------------------------------------- D. return navigation / back / forward
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    const cycleOn = async (label) => {
      // Sample densely right after arriving; a fresh cycle must be visible.
      const frames = [];
      for (let i = 0; i < 12; i++) {
        frames.push(await readTargets(page));
        await page.waitForTimeout(60);
      }
      const scrambled = frames.some(anyScrambling);
      const settled = (frames[frames.length - 1].items || []).every(
        (i) => !i.final || i.live === i.final
      );
      return { label, scrambled, settled };
    };

    await page.goto(BASE + '/', { waitUntil: 'load' });
    const first = await cycleOn('first-entry');

    // Internal navigation via a real link, then back to the landing page.
    await page.goto(BASE + '/how-it-works', { waitUntil: 'load' });
    await page.waitForTimeout(150);
    await page.goBack({ waitUntil: 'load' });
    const back = await cycleOn('browser-back');

    await page.goForward({ waitUntil: 'load' });
    const forwardOnOther = await page.url();
    await page.goBack({ waitUntil: 'load' });
    const secondBack = await cycleOn('back-after-forward');

    await page.reload({ waitUntil: 'load' });
    const reloaded = await cycleOn('reload');

    report.tests.D_returnNavigation = {
      firstEntry: first,
      internalThenBack: back,
      forwardLandedOn: forwardOnOther,
      backAgain: secondBack,
      reload: reloaded,
    };
    await ctx.close();
  }

  // --------------------------------------------------------------- E. mobile 390
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'load' });
    let scrambled = false;
    for (let i = 0; i < 14; i++) {
      const snap = await readTargets(page);
      if (anyScrambling(snap)) scrambled = true;
      await page.waitForTimeout(60);
    }
    const geo = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
      bodyScrollWidth: document.body.scrollWidth,
    }));
    report.tests.E_mobile = {
      scrambledWhileOffscreen: scrambled,
      horizontalOverflow: geo.scrollWidth > geo.clientWidth + 1,
      geometry: geo,
    };
    await page.locator(SECTION).screenshot({ path: path.join(OUT, 'E-mobile.png') });
    await ctx.close();
  }

  await browser.close();
  await writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
