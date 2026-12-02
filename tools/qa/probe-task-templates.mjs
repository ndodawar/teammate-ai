/**
 * T-6.09 — browser evidence for context-aware task-template generation.
 *
 * Not a test file: it drives real Chromium against a running app, because the
 * claims under audit are claims about a rendered screen, and the node-environment
 * Vitest cannot see a browser:
 *
 *   1. the creation form collects a description and technologies (T-6.09 wiring),
 *   2. a generation that succeeds shows a review list in which nothing is saved,
 *   3. the user can edit a title and a description before saving,
 *   4. the user can delete a proposal, and it never reaches the task register,
 *   5. the user can add a manual row to the same list,
 *   6. confirming ONE row saves exactly one task, and only then does the register
 *      count go up,
 *   7. a fallback is shown as an explanation with the manual path, never as a
 *      list of tasks.
 *
 * Usage: node tools/qa/probe-task-templates.mjs [baseUrl]
 *   Requires the app running (npm run dev) with a reachable Supabase and a
 *   working text provider. Exit 0 = every assertion held; 1 = at least one
 *   failed; 2 = Playwright not resolvable.
 *
 * Data: creates projects through the public API and prints their codes so they
 * can be removed afterwards. It never deletes.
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

/** Controlled React inputs need real keystrokes; `fill()` was measured not to
 *  reach component state in this repo. */
async function typeInto(page, selector, text) {
  const el = page.locator(selector);
  await el.click();
  await el.press('ControlOrMeta+a');
  await el.press('Delete');
  await el.pressSequentially(text, { delay: 8 });
}

async function createProject({ title, description, technologies }) {
  const res = await fetch(`${BASE}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, deadline: '2026-12-31', description, technologies }),
  });
  const json = await res.json();
  if (!res.ok || !json.code) throw new Error(`createProject failed: ${JSON.stringify(json)}`);
  return json.code;
}

const browser = await chromium.launch({
  executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  /* ---- 1. the creation form collects context ---------------------------- */
  const CODE = await createProject({
    title: 'Aplikasi E-Commerce Probe T609',
    description:
      'Toko online untuk menjual produk kerajinan: katalog produk, keranjang belanja, pembayaran, dan pelacakan pesanan.',
    technologies: ['Next.js', 'PostgreSQL', 'Midtrans'],
  });
  console.log(`project (ai path) = ${CODE}`);

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  const hasDescription = await page.locator('#description').count();
  const hasTechnologies = await page.locator('#technologies').count();
  check('form pembuatan proyek punya field deskripsi', hasDescription === 1);
  check('form pembuatan proyek punya field teknologi', hasTechnologies === 1);

  /* ---- 2. generation produces an unsaved review list -------------------- */
  await page.goto(`${BASE}/p/${CODE}/tasks`, { waitUntil: 'networkidle' });

  await page.getByRole('button', { name: 'Buat usulan dari konteks proyek' }).click();

  // The progress indicator must appear while the request is in flight.
  const sawProgress = await page
    .locator('[data-testid="generation-progress"]')
    .waitFor({ state: 'visible', timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  check('indikator proses generasi tampil', sawProgress);

  const review = page.locator('[data-testid="proposal-review"]');
  const reviewAppeared = await review
    .waitFor({ state: 'visible', timeout: 60_000 })
    .then(() => true)
    .catch(() => false);
  check('daftar usulan tampil setelah generasi', reviewAppeared);

  if (reviewAppeared) {
    const proposalItems = review.locator('li[data-testid^="proposal-"]');
    const count = await proposalItems.count();
    check('usulan berisi lebih dari satu tugas', count > 1, `${count} baris`);

    const emptyState = page.getByText('Gagal memuat daftar tugas.');
    check('tidak ada error muat', (await emptyState.count()) === 0);

    /* ---- 3. edit a title and a description ----------------------------- */
    const firstKey = await proposalItems.first().getAttribute('data-testid');
    const key = firstKey.replace('proposal-', '');

    await typeInto(page, `#title-${key}`, 'Judul yang diubah pengguna');
    await typeInto(page, `#desc-${key}`, 'Deskripsi yang juga diubah pengguna.');

    const titleValue = await page.locator(`#title-${key}`).inputValue();
    const descValue = await page.locator(`#desc-${key}`).inputValue();
    check('judul usulan bisa diedit', titleValue === 'Judul yang diubah pengguna', titleValue);
    check('deskripsi usulan bisa diedit', descValue === 'Deskripsi yang juga diubah pengguna.', descValue);

    /* ---- 4. delete a proposal ------------------------------------------ */
    const beforeDelete = await proposalItems.count();
    const victimKey = (await proposalItems.last().getAttribute('data-testid')).replace('proposal-', '');
    const victimTitle = await page.locator(`#title-${victimKey}`).inputValue();
    await page
      .locator(`[data-testid="proposal-${victimKey}"]`)
      .getByRole('button', { name: 'Hapus usulan' })
      .click();
    const afterDelete = await review.locator('li[data-testid^="proposal-"]').count();
    check('usulan bisa dihapus dari daftar', afterDelete === beforeDelete - 1, `${beforeDelete} → ${afterDelete}`);

    /* ---- 5. add a manual row ------------------------------------------- */
    await review.getByRole('button', { name: 'Tambah tugas', exact: true }).click();
    const afterAdd = await review.locator('li[data-testid^="proposal-"]').count();
    check('baris manual bisa ditambahkan', afterAdd === afterDelete + 1, `${afterDelete} → ${afterAdd}`);

    /* ---- 6. confirm exactly one, and nothing else is saved -------------- */
    const registerRowsBefore = await page.locator('[data-testid="task-row"]').count();
    const registerTextBefore = await page
      .locator('[data-testid="task-count"]')
      .textContent()
      .catch(() => null);

    await page
      .locator(`[data-testid="proposal-${key}"]`)
      .getByRole('button', { name: 'Simpan', exact: true })
      .click();

    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-testid="task-row"]').length === expected,
      registerRowsBefore + 1,
      { timeout: 20_000 }
    ).catch(() => {});

    const registerRowsAfter = await page.locator('[data-testid="task-row"]').count();
    check(
      'konfirmasi satu usulan menyimpan tepat satu tugas',
      registerRowsAfter === registerRowsBefore + 1,
      `${registerRowsBefore} → ${registerRowsAfter}`
    );

    const remaining = await review.locator('li[data-testid^="proposal-"]').count();
    check('baris yang dikonfirmasi hilang dari daftar usulan', remaining === afterAdd - 1, `${remaining}`);

    // The edited content is what landed in the register.
    const registerHasEdited = await page.getByText('Judul yang diubah pengguna', { exact: true }).count();
    check('tugas tersimpan memakai judul hasil editan', registerHasEdited >= 1);

    // The deleted proposal never reached the register.
    const registerHasDeleted =
      victimTitle.trim() === ''
        ? 0
        : await page.getByText(victimTitle, { exact: true }).count();
    check('usulan yang dihapus tidak pernah tersimpan', registerHasDeleted === 0, victimTitle);

    const countTextAfter = await page
      .locator('[data-testid="task-count"]')
      .textContent()
      .catch(() => null);
    check(
      'penghitung tugas ikut bertambah',
      countTextAfter !== null && registerTextBefore !== null && countTextAfter !== registerTextBefore,
      `${registerTextBefore} → ${countTextAfter}`
    );

    // Reload: the saved task survives, the unsaved proposals do not.
    await page.reload({ waitUntil: 'networkidle' });
    const reviewAfterReload = await page.locator('[data-testid="proposal-review"]').count();
    const savedAfterReload = await page.getByText('Judul yang diubah pengguna', { exact: true }).count();
    check('usulan yang belum dikonfirmasi tidak tersimpan setelah reload', reviewAfterReload === 0);
    check('tugas terkonfirmasi tetap ada setelah reload', savedAfterReload >= 1);
  }

  /* ---- 7. fallback is shown honestly ---------------------------------- */
  const FALLBACK_CODE = await createProject({
    title: 'dd',
    description: null,
    technologies: null,
  });
  console.log(`project (fallback path) = ${FALLBACK_CODE}`);

  await page.goto(`${BASE}/p/${FALLBACK_CODE}/tasks`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Buat usulan dari konteks proyek' }).click();

  const fallback = page.locator('[data-testid="generation-fallback"]');
  const fallbackAppeared = await fallback
    .waitFor({ state: 'visible', timeout: 60_000 })
    .then(() => true)
    .catch(() => false);
  check('fallback tampil saat konteks tidak cukup', fallbackAppeared);

  if (fallbackAppeared) {
    const reason = await fallback.getAttribute('data-fallback-reason');
    check('fallback menyebut alasannya', reason === 'insufficient-context', String(reason));

    const body = await fallback.textContent();
    check('fallback menyebut jalur manual', /manual/i.test(body || ''));
    check('fallback tidak mengklaim sebagai hasil AI', !/AI membuat|AI menghasilkan/i.test(body || ''));

    const proposalsInFallback = await page.locator('[data-testid="proposal-review"]').count();
    check('fallback tidak menampilkan daftar tugas rekaan', proposalsInFallback === 0);

    // The manual path stays open from inside the fallback panel.
    await fallback.getByRole('button', { name: 'Tambah tugas manual' }).click();
    const manualOpened = await page.locator('[data-testid="proposal-review"]').count();
    check('jalur manual tetap terbuka dari panel fallback', manualOpened === 1);

    await page.screenshot({ path: '.qa/t609-fallback.png', fullPage: false }).catch(() => {});
  }

  await page.goto(`${BASE}/p/${CODE}/tasks`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: '.qa/t609-ai-proposals.png', fullPage: false }).catch(() => {});
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  for (const f of failed) console.log(`  FAILED: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  process.exit(1);
}
process.exit(0);
