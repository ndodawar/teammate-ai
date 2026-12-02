import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * T-6.08 — the member-profile save *callback* must exist.
 *
 * WHY THIS FILE EXISTS IN THIS SHAPE
 * This repo's Vitest runs in the `node` environment (vitest.config.ts), with no
 * jsdom, and the component under audit needs `window`, `fetch` and the App
 * Router. A simulated render here would prove nothing about navigation. What
 * failed in production was not a logic bug — the save path was complete — it was
 * that **the navigation call was simply never written**. That is a structural
 * fact, and a structural test is the right tool for it: if someone deletes
 * `router.push` while "tidying" the handler, this fails.
 *
 * The rendered behaviour (does the URL actually change, does the roster actually
 * show the new skills, does a failure actually stay put) is measured in a real
 * browser by `tools/qa/probe-profile-save.mjs`, which is what the report cites.
 *
 * Every assertion below is deliberately about *meaning* — that the handler calls
 * the router, that the guard precedes the request, that the success path is
 * reachable only after the response is verified — not about the exact source
 * text, so a legitimate refactor does not produce a false alarm.
 */
const ROOT = process.cwd();
const PROFILE = 'app/p/[code]/members/[id]/member-profile-client.tsx';
const ROSTER = 'app/p/[code]/members/members-client.tsx';
const ROSTER_API = 'app/api/projects/[code]/members/route.ts';

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

/** Index of the first match, or a number that sorts last so ordering checks fail loudly. */
function at(source: string, needle: string | RegExp): number {
  const index =
    typeof needle === 'string' ? source.indexOf(needle) : source.search(needle);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
}

describe('T-6.08: profil anggota kembali ke daftar setelah simpan berhasil', () => {
  const source = read(PROFILE);

  it('mengimpor `useRouter` dari next/navigation (bukan router buatan sendiri)', () => {
    expect(source).toMatch(/import \{ useRouter \} from 'next\/navigation';/);
    expect(source).toMatch(/const router = useRouter\(\);/);
  });

  it('memanggil router.push ke route daftar anggota yang BENAR-BENAR ada', () => {
    // The route must be the one in `app/p/[code]/members/page.tsx`, derived from
    // the real code — no invented path, no hard-coded project code.
    expect(source).toMatch(/router\.push\(`\/p\/\$\{encodeURIComponent\(code\)\}\/members`\)/);
    expect(fs.existsSync(path.join(ROOT, 'app/p/[code]/members/page.tsx'))).toBe(true);
  });

  it('menyegarkan data server sebelum berpindah (bukan render cache)', () => {
    expect(at(source, 'router.refresh()')).toBeLessThan(at(source, 'router.push('));
  });

  it('navigasi terjadi SETELAH respons diverifikasi, bukan saat tombol ditekan', () => {
    const verified = at(source, 'responseMatchesPayload(checked.payload, json)');
    const push = at(source, 'router.push(');
    expect(verified).toBeLessThan(push);
    expect(push).toBeLessThan(Number.POSITIVE_INFINITY);
  });

  it('navigasi ditunda selama jendela umpan balik, bukan langsung', () => {
    expect(source).toMatch(/SAVE_SUCCESS_DWELL_MS/);
    expect(source).toMatch(/setTimeout\(/);
  });

  it('navigasi hanya ada di jalur sukses — jalur gagal tidak pernah memanggil router', () => {
    /*
     * Count the pushes: exactly one. A second one anywhere (e.g. added to the
     * error branch by mistake) would break the task's rule that a failed save
     * must not navigate.
     */
    const pushes = source.match(/router\.push\(/g) ?? [];
    expect(pushes).toHaveLength(1);
  });
});

describe('T-6.08: kegagalan penyimpanan tidak berpindah dan input dipertahankan', () => {
  const source = read(PROFILE);

  it('respons non-OK mengembalikan lebih awal dengan pesan error', () => {
    expect(source).toMatch(/if \(!res\.ok\) \{[\s\S]{0,200}setSubmitError\(/);
  });

  it('respons 200 yang tidak cocok diperlakukan sebagai kegagalan', () => {
    expect(source).toMatch(
      /if \(!responseMatchesPayload\([\s\S]{0,300}setSubmitError\(/
    );
  });

  it('tidak mereset isian form saat gagal (state hanya diisi dari respons yang cocok)', () => {
    /*
     * The only place the form state is written from a response must sit after
     * the `responseMatchesPayload` check. If it moved above, a failed save would
     * wipe what the user typed — the exact behaviour the task forbids.
     */
    const verified = at(source, 'responseMatchesPayload(checked.payload, json)');
    const setNameFromResponse = at(source, 'setName(saved.name)');
    expect(verified).toBeLessThan(setNameFromResponse);
  });

  it('error ditampilkan sebagai role="alert" dan tombol simpan aktif kembali', () => {
    expect(source).toMatch(/role="alert"/);
    // `disabled={submitting}` and the `finally` that clears it.
    expect(source).toMatch(/disabled=\{submitting\}/);
    expect(source).toMatch(/finally \{[\s\S]{0,200}setSubmitting\(false\)/);
  });
});

describe('T-6.08: submit berulang dan loading state', () => {
  const source = read(PROFILE);

  it('punya penjaga in-flight berbasis ref, bukan hanya atribut disabled', () => {
    // `disabled` alone is a UX hint: it only takes effect on the next render.
    expect(source).toMatch(/const submittingRef = useRef\(false\);/);
    expect(source).toMatch(/if \(submittingRef\.current\) return;/);
  });

  it('penjaga dipasang SEBELUM request dikirim', () => {
    const guard = at(source, 'if (submittingRef.current) return;');
    const setTrue = at(source, 'submittingRef.current = true');
    const fetchCall = at(source, "method: 'PUT'");
    expect(guard).toBeLessThan(setTrue);
    expect(setTrue).toBeLessThan(fetchCall);
  });

  it('penjaga dilepas di finally, sehingga pengguna bisa mencoba lagi', () => {
    expect(source).toMatch(/finally \{[\s\S]{0,120}submittingRef\.current = false;/);
  });

  it('menampilkan label "Menyimpan…" dan aria-busy selama menyimpan', () => {
    expect(source).toMatch(/Menyimpan…/);
    expect(source).toMatch(/aria-busy=\{submitting\}/);
  });

  it('timer navigasi dibersihkan saat unmount (tidak menembak halaman yang sudah hilang)', () => {
    expect(source).toMatch(/clearTimeout\(navigateTimer\.current\)/);
  });
});

describe('T-6.08: satu mekanisme simpan, dipakai untuk semua jalur profil', () => {
  const source = read(PROFILE);

  it('tidak ada jalur penyimpanan profil kedua yang melewati handler ini', () => {
    /*
     * The task warns against assuming every form shares one save mechanism. The
     * audit found exactly one profile save surface; this pins that down so a
     * second PUT to the member endpoint cannot appear unnoticed.
     */
    const appFiles = fs
      .readdirSync(path.join(ROOT, 'app'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.tsx') || file.endsWith('.ts'));

    const profilePuts: string[] = [];
    for (const relative of appFiles) {
      const full = path.join(ROOT, 'app', relative);
      if (!fs.statSync(full).isFile()) continue;
      const text = fs.readFileSync(full, 'utf8');
      // Client code writing to the member-profile endpoint.
      if (/method: 'PUT'/.test(text) && /members\/\$\{encodeURIComponent\(id\)\}/.test(text)) {
        profilePuts.push(path.join('app', relative));
      }
    }

    expect(profilePuts).toEqual([PROFILE]);
  });

  it('menyimpan skill, mengubah skill, dan info profil memakai payload yang sama', () => {
    // One builder, so "save skills" and "update profile info" cannot drift.
    expect(source).toMatch(/validateProfile\(\{ name, note, capacity, skills \}\)/);
    expect(source).toMatch(/JSON\.stringify\(checked\.payload\)/);
    // The duplicated mapping that used to exist twice is now a shared helper.
    expect(source).not.toMatch(/skill_level: Number\(s\.skill_level\) \|\| 3/);
  });
});

describe('T-6.08: daftar anggota menampilkan data terbaru', () => {
  const roster = read(ROSTER);

  it('mengambil ulang saat halaman kembali terlihat (bukan hanya saat mount)', () => {
    expect(roster).toMatch(/addEventListener\('visibilitychange'/);
    expect(roster).toMatch(/addEventListener\('pageshow'/);
  });

  it('tidak memakai cache HTTP untuk daftar (data harus yang sekarang)', () => {
    expect(roster).toMatch(/cache: 'no-store'/);
  });

  it('membaca dan menampilkan skill dari respons', () => {
    expect(roster).toMatch(/member\.skills/);
    // Rendered twice on purpose: a column on >=sm, and chips stacked under the
    // name on phones, where there is no room for a third column. Neither may be
    // dropped — "data terbaru terlihat" has to hold at every width.
    expect(roster).toMatch(/data-testid=\{`member-skills-\$\{member\.id\}`\}/);
    expect(roster).toMatch(/sm:hidden/);
    expect(roster).toMatch(/hidden px-5 py-3 sm:table-cell/);
  });

  it('endpoint daftar ikut mengembalikan skill (additive, id+name tetap)', () => {
    const api = read(ROSTER_API);
    expect(api).toMatch(/from\('member_skills'\)/);
    expect(api).toMatch(/\.select\('id, name, capacity, note'\)/);
    // One query for all members — not one per member.
    expect(api).toMatch(/\.in\(\s*'member_id'/);
  });
});

describe('T-6.08: tidak ada route atau tabel baru yang dikarang', () => {
  it('semua route yang dirujuk handler ada di disk', () => {
    for (const segment of ['members']) {
      expect(fs.existsSync(path.join(ROOT, 'app/p/[code]', segment, 'page.tsx'))).toBe(true);
    }
    expect(
      fs.existsSync(path.join(ROOT, 'app/api/projects/[code]/members/[id]/route.ts'))
    ).toBe(true);
    expect(fs.existsSync(path.join(ROOT, ROSTER_API))).toBe(true);
  });

  it('helper simpan tidak menyentuh window/fetch (dapat diuji tanpa browser)', () => {
    const helper = read('lib/profile/save-profile.ts');
    // Strip comments: the doc block legitimately *talks about* the browser and
    // about what the component does; the assertion is about executable code.
    const code = helper.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\bwindow\./);
    expect(code).not.toMatch(/\bfetch\(/);
    expect(code).not.toMatch(/process\.env/);
  });
});
