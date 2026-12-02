/**
 * T-6.08 — browser evidence for the member-profile save callback (FR-03).
 *
 * Not a test file: it drives real Chromium against a running app, because the
 * claim under audit ("after saving, the user returns to Profil Anggota and sees
 * the latest data") is a claim about navigation and rendered data, and a DOM
 * simulation in the node-environment Vitest cannot prove either. The Vitest
 * suites cover the pure save contract (`test/ui/profile-save-callback.test.ts`)
 * and the route/API wiring; this script covers what only a browser can answer:
 *
 *   1. a successful save navigates to `/p/<code>/members`,
 *   2. the roster then shows the skills that were just saved (fresh, not cached),
 *   3. a failed save does NOT navigate, keeps the typed input, and the retry works,
 *   4. the loading state is visible and repeated submits issue exactly ONE PUT,
 *   5. a save that gets a 200 but a mismatched echo does not navigate either.
 *
 * Usage: node tools/qa/probe-profile-save.mjs [baseUrl]
 *   Requires the app already running (npm run dev) and a reachable Supabase.
 *   Exit 0 = every assertion held; 1 = at least one failed; 2 = no Playwright.
 *
 * Data: it creates ONE project and ONE member through the public API to have real
 * ids, and prints them so they can be removed afterwards. It never deletes.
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

/** Type into a controlled React input. `fill()` was measured not to reach the
 *  component state in this repo, which silently turns assertions into no-ops. */
async function typeInto(page, selector, text) {
  const el = page.locator(selector);
  await el.click();
  await el.pressSequentially(text, { delay: 8 });
}

async function main() {
  // 1. Real project + member from the product's own API (no fabricated ids).
  const createdProject = await fetch(`${BASE}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Probe Simpan Profil T-6.08', deadline: '2026-12-31' }),
  });
  if (!createdProject.ok) {
    console.error(`could not create a probe project: HTTP ${createdProject.status}`);
    process.exit(2);
  }
  const project = await createdProject.json();
  const createdMember = await fetch(`${BASE}/api/projects/${project.code}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Anggota Probe T608' }),
  });
  if (!createdMember.ok) {
    console.error(`could not create a probe member: HTTP ${createdMember.status}`);
    process.exit(2);
  }
  const member = await createdMember.json();
  console.log(`probe project: ${project.code}  member: ${member.id}\n`);

  const profileUrl = `${BASE}/p/${project.code}/members/${member.id}`;
  const rosterUrl = `${BASE}/p/${project.code}/members`;

  const browser = await chromium.launch({
    executablePath: '/home/nando/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
    args: ['--no-sandbox'],
  });

  /* ------------------------------------------------------------------ *
   * A. Successful save → feedback → navigate → fresh data on the roster
   * ------------------------------------------------------------------ */
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    // Count PUTs, so "repeated submit" can be proven rather than argued.
    let putCount = 0;
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().includes('/api/projects/')) putCount++;
    });

    await page.goto(profileUrl, { waitUntil: 'networkidle' });

    // Fill the profile: name, capacity, and two skills.
    await typeInto(page, '#member-name', 'Probe Rani');
    await page.locator('#member-name').fill('Probe Rani');
    await page.locator('#member-capacity').fill('12');

    await page.getByRole('button', { name: /tambah keterampilan/i }).click();
    await typeInto(page, '#skill-name-0', 'Frontend T608');
    await page.locator('#skill-level-0').selectOption('5');
    await page.locator('#interest-level-0').selectOption('4');

    await page.getByRole('button', { name: /tambah keterampilan/i }).click();
    await typeInto(page, '#skill-name-1', 'Dokumentasi T608');
    await page.locator('#skill-level-1').selectOption('2');
    await page.locator('#interest-level-1').selectOption('5');

    check(
      'form reflects the typed skills before saving',
      (await page.locator('#skill-name-0').inputValue()) === 'Frontend T608'
    );

    // Press Save and immediately try to press it again (the double-click case).
    const save = page.getByRole('button', { name: /simpan profil|menyimpan/i }).first();
    await save.click();
    // The second press happens while the first request is in flight.
    await page
      .getByRole('button', { name: /menyimpan/i })
      .first()
      .click({ force: true, timeout: 1000 })
      .catch(() => {});

    /*
     * Loading state, measured honestly.
     *
     * A single instantaneous `isVisible()` was a race, not a measurement: the
     * save completes in well under 100ms locally, and this probe's very next
     * call (`getByRole('status')…`) sometimes was not issued until after the
     * banner had already gone. So: first assert the button reports the in-flight
     * state, then poll for the banner at a cadence far below `SAVE_SUCCESS_DWELL_MS`
     * (900ms). The banner was confirmed present from ~300ms to ~1200ms, i.e. it
     * lives for the whole dwell window.
     */
    const loadingVisible = await page
      .getByRole('button', { name: /menyimpan/i })
      .first()
      .isVisible()
      .catch(() => false);
    check('loading state: button reads "Menyimpan…" while saving', loadingVisible);

    let statusSeen = false;
    for (let waited = 0; waited < 1200 && !statusSeen; waited += 50) {
      statusSeen =
        (await page
          .locator('[role="status"]')
          .filter({ hasText: /berhasil disimpan/i })
          .count()
          .catch(() => 0)) > 0;
      if (!statusSeen) await page.waitForTimeout(50);
    }
    check('success feedback is shown before the navigation', statusSeen);
    if (statusSeen) {
      await page.screenshot({ path: '.qa/t-6.08/profile-saved-feedback.png' });
    }

    // …then the navigation happens on its own.
    await page.waitForURL(`${rosterUrl}`, { timeout: 15000 }).catch(() => {});
    check(
      'success: user is returned to the Profil Anggota roster',
      page.url() === rosterUrl,
      page.url()
    );

    check('repeated submit: exactly one PUT was issued', putCount === 1, `PUT count = ${putCount}`);

    // Fresh data: the roster must show the skills that were just saved.
    await page.waitForLoadState('networkidle');
    // The row, not the skills cell: below `sm` the cell is hidden and the chips
    // render stacked under the name, so the row is the width-independent anchor.
    const row = page.locator('tr', { hasText: 'Probe Rani' }).first();
    await row.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    const cellText = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ');
    check(
      'fresh data: roster shows the skill saved a moment ago',
      /Frontend T608/i.test(cellText),
      cellText
    );
    check(
      'fresh data: roster shows the second skill too (order preserved)',
      /Dokumentasi T608/i.test(cellText) &&
        cellText.indexOf('Frontend T608') < cellText.indexOf('Dokumentasi T608')
    );
    check(
      'fresh data: roster shows the levels that were saved (5/4)',
      /5\/4/.test(cellText),
      cellText
    );
    const capacityShown = /12 jam/.test(await page.locator('body').innerText());
    check('fresh data: roster shows the saved weekly capacity', capacityShown);

    // And the API itself has it — the table is not just echoing its own state.
    const apiAfter = await fetch(`${BASE}/api/projects/${project.code}/members`).then((r) => r.json());
    const apiRow = apiAfter.find((row) => row.id === member.id);
    check(
      'persisted: GET /members returns the saved skills from the database',
      Array.isArray(apiRow?.skills) &&
        apiRow.skills.length === 2 &&
        apiRow.skills[0].skill_name === 'Frontend T608' &&
        apiRow.skills[0].skill_level === 5,
      JSON.stringify(apiRow?.skills ?? null)
    );

    await page.screenshot({ path: '.qa/t-6.08/roster-after-save.png' });
    await context.close();
  }

  /* ------------------------------------------------------------------ *
   * B. Editing an existing skill then saving — same callback
   * ------------------------------------------------------------------ */
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(profileUrl, { waitUntil: 'networkidle' });

    // The saved skills came back from the server.
    check(
      'edit: the previously saved skills are loaded into the form',
      (await page.locator('#skill-name-0').inputValue()) === 'Frontend T608'
    );

    // Rename skill #1 and change its interest, then save.
    await page.locator('#skill-name-0').fill('Frontend Lanjutan T608');
    await page.locator('#interest-level-0').selectOption('2');
    await page.getByRole('button', { name: /simpan profil/i }).first().click();
    try {
      await page.waitForURL(rosterUrl, { timeout: 15000 });
    } catch (error) {
      console.log(`  (edit did not navigate: ${String(error).split('\n')[0]})`);
    }
    check('edit: returns to the roster after saving a changed skill', page.url() === rosterUrl, page.url());

    await page.waitForLoadState('networkidle');
    const cellText = (
      await page
        .locator('tr', { hasText: 'Probe Rani' })
        .first()
        .innerText()
        .catch(() => '')
    ).replace(/\s+/g, ' ');
    check(
      'edit: roster shows the edited skill name',
      /Frontend Lanjutan T608/i.test(cellText),
      cellText
    );
    check('edit: roster shows the edited interest level (5/2)', /5\/2/.test(cellText), cellText);
    await context.close();
  }

  /* ------------------------------------------------------------------ *
   * C. Profile-only update (no skills touched) — the "edit info" path
   * ------------------------------------------------------------------ */
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(profileUrl, { waitUntil: 'networkidle' });
    await page.locator('#member-capacity').fill('7');
    await page.locator('#member-note').fill('Catatan probe T608');
    await page.getByRole('button', { name: /simpan profil/i }).first().click();
    // NOT `catch(() => {})`: swallowing the wait error made a real failure look
    // like a phantom "browser closed" two sections later. Wait, then assert.
    try {
      await page.waitForURL(rosterUrl, { timeout: 15000 });
    } catch (error) {
      console.log(`  (navigation did not happen: ${String(error).split('\n')[0]})`);
      await page.screenshot({ path: '.qa/t-6.08/profile-info-stuck.png' });
    }
    check('profile info: returns to the roster after updating capacity/note', page.url() === rosterUrl, page.url());

    const persisted = await fetch(
      `${BASE}/api/projects/${project.code}/members/${member.id}`
    ).then((r) => r.json());
    check(
      'profile info: capacity and note are persisted',
      Number(persisted.capacity) === 7 && persisted.note === 'Catatan probe T608',
      `capacity=${persisted.capacity} note=${persisted.note}`
    );
    check(
      'profile info: skills were not lost by the profile-only save',
      Array.isArray(persisted.skills) && persisted.skills.length === 2
    );
    await context.close();
  }

  /* ------------------------------------------------------------------ *
   * D. Failed save → NO navigation, input preserved, retry works
   * ------------------------------------------------------------------ */
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    // Make the first PUT fail at the network layer, then let the retry through.
    let attempts = 0;
    await page.route('**/api/projects/*/members/*', async (route, request) => {
      if (request.method() === 'PUT') {
        attempts++;
        if (attempts === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Server sedang sibuk. Coba lagi.' }),
          });
          return;
        }
      }
      await route.continue();
    });

    await page.goto(profileUrl, { waitUntil: 'networkidle' });
    await page.locator('#member-note').fill('Input yang harus bertahan T608');

    await page.getByRole('button', { name: /simpan profil/i }).first().click();

    const errorVisible = await page
      .getByRole('alert')
      .filter({ hasText: /sibuk|coba lagi/i })
      .first()
      .isVisible()
      .catch(() => false);
    check('failure: a clear error message is shown', errorVisible);

    // Give the dwell window (and then some) a chance to navigate. It must not.
    await page.waitForTimeout(2000);
    check(
      'failure: NO navigation happened',
      page.url() === profileUrl,
      page.url()
    );
    check(
      'failure: the typed input is preserved',
      (await page.locator('#member-note').inputValue()) === 'Input yang harus bertahan T608'
    );
    check(
      'failure: the save button is enabled again for a retry',
      await page.getByRole('button', { name: /simpan profil/i }).first().isEnabled()
    );

    // Retry: the second attempt is allowed through and must succeed + navigate.
    await page.getByRole('button', { name: /simpan profil/i }).first().click();
    try {
      await page.waitForURL(rosterUrl, { timeout: 15000 });
    } catch (error) {
      console.log(`  (retry did not navigate: ${String(error).split('\n')[0]})`);
    }
    check('failure: retry after the error succeeds and navigates', page.url() === rosterUrl, page.url());
    check('failure: exactly two attempts were made (one fail, one retry)', attempts === 2, `attempts=${attempts}`);
    await context.close();
  }

  /* ------------------------------------------------------------------ *
   * E. 200 with a mismatched echo → treated as failure, no navigation
   * ------------------------------------------------------------------ */
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    await page.route('**/api/projects/*/members/*', async (route, request) => {
      if (request.method() === 'PUT') {
        // A "successful" response that silently dropped the skills.
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: member.id, name: 'Probe Rani', capacity: 7, note: null, skills: [] }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(profileUrl, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /simpan profil/i }).first().click();
    await page.waitForTimeout(2000);

    check(
      'mismatched echo: a 200 that lost the skills does NOT navigate',
      page.url() === profileUrl,
      page.url()
    );
    const alertText = await page.getByRole('alert').first().innerText().catch(() => '');
    check(
      'mismatched echo: the user is told the server did not confirm the save',
      /tidak mengonfirmasi/i.test(alertText),
      alertText.replace(/\n/g, ' ')
    );
    await context.close();
  }

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  console.log(`\ncleanup: project ${project.code}, member ${member.id}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
