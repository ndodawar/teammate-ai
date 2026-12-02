/**
 * FR-01 — "Tautan akses proyek" (PRD US-01: "Sistem menghasilkan tautan akses
 * proyek"; MVP journey step 4: "Ketua membagikan tautan proyek kepada anggota").
 *
 * T-6.07 audit finding: the product computed the project link and then only ever
 * used it as the "Kelola anggota" button's `href` in the creation success panel.
 * A reader could not see the link, copy it, or send it to anyone. The code was
 * displayed as text, which on a phone means retyping 24 hex characters.
 *
 * This module is the whole share contract, kept free of React and of `window` so
 * it can be tested in the node Vitest environment:
 *
 *   - which routes count as "inside a project" and what the share link is,
 *   - what the member-facing acceptance rule is (NFR-16's 24-hex code),
 *   - whether a copied link can be trusted to be the current project's.
 *
 * NOTHING HERE MAY INVENT A URL. Every path is derived from the real route
 * structure that exists in `app/p/[code]/` (members, tasks, result) and from the
 * code the server actually issued. `resolveProjectShare` refuses to build a link
 * for anything that is not a valid project code, because a share link that
 * "looks valid" but 404s is worse than no button at all.
 */

/** The project code format the server issues and every route validates. */
export const PROJECT_CODE_PATTERN = /^[0-9a-f]{24}$/;

/**
 * PRD NFR-16 sets the floor at 10 characters; the implementation issues 24 hex
 * (12 random bytes, see `generateProjectCode`). The acceptance rule below uses
 * the floor, not the current width, so this check does not silently forbid a
 * future shorter-but-still-legal code.
 */
export const PROJECT_CODE_MIN_LENGTH = 10;

/** Where inside a project the first route lives. Matches `app/p/[code]/members`. */
const ENTRY_SEGMENT = 'members';

export type ProjectShareState =
  | { ok: true; code: string; path: string }
  | { ok: false; reason: 'empty' | 'too-short' | 'not-hex' };

/**
 * The in-app path a project is shared as.
 *
 * `/p/<code>/members` is the entry route: US-02 has the member open the link and
 * fill in their profile, and the members roster is where the profile links are
 * reached from. It is also the route the creation API already returns in
 * `link`, so this function and the server cannot drift apart.
 */
export function projectPath(code: string): string {
  return `/p/${encodeURIComponent(code.trim())}/${ENTRY_SEGMENT}`;
}

/**
 * Validate a code and produce the share path, or say exactly why it cannot.
 *
 * Order matters: the reason is surfaced to the user ("kode belum dimuat" vs
 * "kode tidak valid"), so an empty code must not be reported as malformed.
 */
export function resolveProjectShare(code: string | null | undefined): ProjectShareState {
  const trimmed = (code ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.length < PROJECT_CODE_MIN_LENGTH) return { ok: false, reason: 'too-short' };
  if (!PROJECT_CODE_PATTERN.test(trimmed)) return { ok: false, reason: 'not-hex' };
  return { ok: true, code: trimmed, path: projectPath(trimmed) };
}

/**
 * Absolute URL for the clipboard.
 *
 * `origin` is passed in rather than read from `window` so the function is pure.
 * The path is always the root-relative one from `resolveProjectShare`, which is
 * what keeps the copied link on the project's own deployment: no host is ever
 * taken from user input, and a code containing `/` or `..` cannot be injected
 * because `resolveProjectShare` has already rejected it.
 */
export function absoluteProjectUrl(origin: string, code: string): string | null {
  const state = resolveProjectShare(code);
  if (!state.ok) return null;
  // Trim a trailing slash so `https://host/` + `/p/x/members` has one separator.
  const base = origin.trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}${state.path}`;
}

/**
 * Is `text` already a link to this project?
 *
 * Used to stop the copy toast claiming success when the clipboard actually holds
 * something else (the browser refused the write and an older entry remained).
 * Deliberately loose on the origin (`/p/<code>/members` is accepted, as are the
 * project's other sections) and strict on the code: it must appear as a whole
 * path segment, so `.../p/aaaa...a1/members` does not count as `.../p/aaaa...a`.
 */
export function isShareLinkFor(text: string, code: string): boolean {
  const state = resolveProjectShare(code);
  if (!state.ok) return false;
  const escaped = state.code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`/p/${escaped}(?:/|$)`).test(text);
}

/**
 * The user-facing sentence for each refusal, so the copy path and the panel show
 * the same words.
 */
export function shareErrorMessage(reason: 'empty' | 'too-short' | 'not-hex'): string {
  switch (reason) {
    case 'empty':
      return 'Kode proyek belum dimuat. Muat ulang halaman lalu coba lagi.';
    case 'too-short':
      return 'Kode proyek tidak valid: kurang dari 10 karakter.';
    case 'not-hex':
      return 'Kode proyek tidak valid. Periksa kembali tautan proyek Anda.';
  }
}
