/**
 * Interaction regression probe for the recommendation matrix (FASE 6).
 *
 * The brief (§12) requires that slider, lock, undo, move and split still work
 * after the visual redesign. Those are the business-logic surfaces, so this
 * script exercises them in a real browser through the app's own `data-testid`
 * handles and reports observable state changes, rather than trusting that a
 * class swap was harmless.
 *
 * Two modelling notes, both learned by running a wrong version first:
 *  - "Pindahkan ke" (not "Pindahkan") expands an inline options list bounded by
 *    `aria-expanded` / `aria-controls`; it is not a <select> and not a dialog.
 *  - "Pecah tugas" opens an inline `split-panel` with row inputs; also not a dialog.
 * A probe looking for dialogs/selects would report "nothing happened" on a UI
 * that is working perfectly.
 *
 * It never calls a live AI provider: it only drives existing UI controls.
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('/home/nando/.npm/_npx/257a462f87570f9c/node_modules/playwright');

const URL = 'http://localhost:3111/p/080b709e126a643db26bd4b6/result';
const b = await chromium.launch({
  executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const ctx = await b.newContext({ viewport: { width: 1440, height: 1200 }, colorScheme: 'light' });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(String(e.message)));
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await p.goto(URL, { waitUntil: 'networkidle', timeout: 120000 });

// The page opens on the "Ringkasan hasil" CARD view; the <table> is the second
// tab. A probe that waits for the table without switching tabs times out against
// a page that is working exactly as designed. Wait for the tablist (which proves
// the recommendation result has arrived), then open the table.
await p.locator('[data-testid="view-tab-matriks"]').waitFor({ timeout: 120000 });
await p.locator('[data-testid="view-tab-matriks"]').click();
await p.locator('[data-testid="matrix"]').waitFor({ timeout: 60000 });
await p.waitForTimeout(800);

const report = {};
const firstTaskId = await p.evaluate(() => {
  const row = document.querySelector('[data-testid="matrix"] tbody tr[data-testid^="row-"]');
  return row?.getAttribute('data-testid')?.replace('row-', '') ?? null;
});
report.firstTaskId = firstTaskId;

/** Reads the weight panel's four values and their printed total. */
const readWeights = () =>
  p.evaluate(() => {
    const sliders = [...document.querySelectorAll('input[type="range"]')];
    const total = [...document.querySelectorAll('span')]
      .map((s) => s.textContent.trim())
      .find((t) => /\d+%$/.test(t) && /^\d+%$/.test(t));
    return { values: sliders.map((s) => s.value), total: total ?? null };
  });

// 1. Weight sliders: changing one must move the value and the printed sum.
report.weightsBefore = await readWeights();
const sliderCount = await p.locator('input[type="range"]').count();
report.sliderCount = sliderCount;
if (sliderCount > 0) {
  const first = p.locator('input[type="range"]').first();
  await first.focus();
  await p.keyboard.press('ArrowRight');
  await p.waitForTimeout(500);
  report.weightsAfter = await readWeights();
  report.sliderChanged = report.weightsBefore.values[0] !== report.weightsAfter.values[0];
}

// 2. Undo: must be present and disabled until an in-session change exists.
const undo = p.getByRole('button', { name: /undo|urungkan/i }).first();
report.undoVisible = await undo.isVisible().catch(() => false);
report.undoDisabledAfterSlider = await undo.isDisabled().catch(() => null);

// 3. Lock: aria-pressed must flip and the label must say Terkunci.
if (firstTaskId) {
  const lock = p.locator(`[data-testid="lock-${firstTaskId}"]`);
  report.lockPresent = (await lock.count()) > 0;
  if (report.lockPresent) {
    const before = await lock.getAttribute('aria-pressed');
    const labelBefore = (await lock.innerText()).trim();
    await lock.click();
    await p.waitForTimeout(700);
    report.lock = {
      pressedBefore: before,
      pressedAfter: await lock.getAttribute('aria-pressed'),
      labelBefore,
      labelAfter: (await lock.innerText()).trim(),
    };
  }
}

// 4. Move: the menu must expand (aria-expanded) and expose options, no throw.
if (firstTaskId) {
  const move = p.locator(`[data-testid="move-${firstTaskId}"]`);
  report.movePresent = (await move.count()) > 0;
  if (report.movePresent) {
    const before = await move.getAttribute('aria-expanded');
    await move.click();
    await p.waitForTimeout(600);
    const controls = await move.getAttribute('aria-controls');
    report.move = {
      expandedBefore: before,
      expandedAfter: await move.getAttribute('aria-expanded'),
      controlsId: controls,
      optionsRendered: controls ? await p.locator(`#${controls}`).count() : 0,
      optionButtons: controls
        ? await p.locator(`#${controls} button, #${controls} [role="option"], #${controls} a`).count()
        : 0,
    };
    // Close it again so it does not sit over the controls the next step drives.
    await move.click().catch(() => {});
    await p.waitForTimeout(300);
  }
}

// 5. Split: the panel must open with the parent's title and hour inputs.
if (firstTaskId) {
  const split = p.locator(`[data-testid="split-${firstTaskId}"]`);
  report.splitPresent = (await split.count()) > 0;
  if (report.splitPresent) {
    await split.first().click();
    await p.waitForTimeout(700);
    const panel = p.locator('[data-testid="split-panel"]');
    report.split = {
      panelOpened: (await panel.count()) > 0,
      heading: (await panel.locator('h2').innerText().catch(() => null))?.slice(0, 60) ?? null,
      hourInputs: await panel.locator('input[type="number"]').count(),
    };
  }
}

// 6. Tabs: switching must move aria-selected and detach the table again.
const tabs = p.getByRole('tab');
report.tabs = await tabs.count();
if (report.tabs > 1) {
  await p.locator('[data-testid="view-tab-ringkasan"]').click();
  await p.waitForTimeout(600);
  report.tabSwitch = {
    ringkasanSelected: await p.locator('[data-testid="view-tab-ringkasan"]').getAttribute('aria-selected'),
    matriksSelected: await p.locator('[data-testid="view-tab-matriks"]').getAttribute('aria-selected'),
    tableDetached: (await p.locator('[data-testid="matrix"]').count()) === 0,
  };
}

// 7. §7 rule: a violating candidate is never drawn as acceptable.
report.belumDapatDibagikan = await p.getByText(/Belum dapat dibagikan/i).count();

report.pageErrors = errors.filter((e) => !/favicon|hydrat/i.test(e)).slice(0, 5);
console.log(JSON.stringify(report, null, 1));
await b.close();
