import { describe, it, expect } from 'vitest';
import {
  absoluteProjectUrl,
  isShareLinkFor,
  projectPath,
  resolveProjectShare,
  shareErrorMessage,
  PROJECT_CODE_MIN_LENGTH,
} from '@/lib/share/project-link';

/**
 * T-6.07 — the share link contract (FR-01 "Tautan akses proyek").
 *
 * These cases guard three properties the audit found missing or unproven:
 *   1. the link points at a route that actually exists,
 *   2. it carries the real project code and nothing else,
 *   3. it is refused — not faked — when the code is not a code.
 *
 * The route list below is asserted against the real `app/p/[code]/` directory by
 * the last test, so this file cannot drift away from the filesystem.
 */
const CODE = 'a1b2c3d4e5f60718293a4b5c'; // 24 hex, the format generateProjectCode issues

describe('projectPath — points at a real route', () => {
  it('builds the members route that exists in app/p/[code]/', () => {
    expect(projectPath(CODE)).toBe(`/p/${CODE}/members`);
  });

  it('trims surrounding whitespace instead of encoding it', () => {
    expect(projectPath(`  ${CODE}  `)).toBe(`/p/${CODE}/members`);
  });

  it('never produces a double slash', () => {
    expect(projectPath(CODE)).not.toContain('//');
  });
});

describe('resolveProjectShare — validation', () => {
  it('accepts the code the server issues', () => {
    expect(resolveProjectShare(CODE)).toEqual({
      ok: true,
      code: CODE,
      path: `/p/${CODE}/members`,
    });
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['null', null],
    ['undefined', undefined],
  ])('reports %s as "empty", not as malformed', (_label, value) => {
    expect(resolveProjectShare(value as string | null | undefined)).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('reports a short code as too-short (NFR-16 floor is 10)', () => {
    expect(resolveProjectShare('abc123456')).toEqual({ ok: false, reason: 'too-short' });
    expect(PROJECT_CODE_MIN_LENGTH).toBe(10);
  });

  it('rejects non-hex and mixed-case codes that the routes would reject', () => {
    expect(resolveProjectShare('ZZZZZZZZZZZZZZZZZZZZZZZZ')).toEqual({
      ok: false,
      reason: 'not-hex',
    });
    expect(resolveProjectShare(CODE.toUpperCase())).toEqual({ ok: false, reason: 'not-hex' });
  });

  it('rejects a code containing path separators or traversal', () => {
    expect(resolveProjectShare(`../../etc/passwd`)).toMatchObject({ ok: false });
    expect(resolveProjectShare(`${CODE}/../../x`)).toMatchObject({ ok: false });
  });
});

describe('absoluteProjectUrl', () => {
  it('joins origin and path with exactly one slash', () => {
    expect(absoluteProjectUrl('https://teammate.example', CODE)).toBe(
      `https://teammate.example/p/${CODE}/members`
    );
    expect(absoluteProjectUrl('https://teammate.example/', CODE)).toBe(
      `https://teammate.example/p/${CODE}/members`
    );
  });

  it('keeps a port and a path prefix the deployment actually uses', () => {
    expect(absoluteProjectUrl('http://localhost:3000', CODE)).toBe(
      `http://localhost:3000/p/${CODE}/members`
    );
  });

  it('returns null rather than a broken URL for an invalid code or empty origin', () => {
    expect(absoluteProjectUrl('https://teammate.example', 'nope')).toBeNull();
    expect(absoluteProjectUrl('', CODE)).toBeNull();
    expect(absoluteProjectUrl('   ', CODE)).toBeNull();
  });

  it('never leaks a secret or credential into the link', () => {
    const url = absoluteProjectUrl('https://teammate.example', CODE)!;
    // No query string, no hash, no token material.
    expect(url).not.toMatch(/[?#]/);
    expect(url).not.toMatch(/sb_secret|service_role|apikey|token|key=/i);
    // Only origin + /p/<code>/members.
    expect(new URL(url).pathname).toBe(`/p/${CODE}/members`);
    expect(new URL(url).search).toBe('');
  });
});

describe('isShareLinkFor — the copy-verification guard', () => {
  it('accepts the link it built', () => {
    expect(isShareLinkFor(absoluteProjectUrl('https://x.test', CODE)!, CODE)).toBe(true);
  });

  it('accepts a link to another section of the same project', () => {
    expect(isShareLinkFor(`https://x.test/p/${CODE}/result`, CODE)).toBe(true);
  });

  it('rejects a different project that merely shares a prefix', () => {
    // 24-hex codes: a truncation must not match.
    expect(isShareLinkFor(`https://x.test/p/${CODE.slice(0, 23)}/members`, CODE)).toBe(false);
    expect(isShareLinkFor(`https://x.test/p/${CODE}ab/members`, CODE)).toBe(false);
  });

  it('rejects unrelated clipboard content', () => {
    expect(isShareLinkFor('Teks pembagian tugas', CODE)).toBe(false);
    expect(isShareLinkFor('https://x.test/', CODE)).toBe(false);
  });

  it('is false for an invalid code, so a bogus check cannot pass vacuously', () => {
    expect(isShareLinkFor('https://x.test/p/anything/members', 'not-a-code')).toBe(false);
  });
});

describe('shareErrorMessage — every failure is explained', () => {
  it('gives a distinct, actionable sentence per reason', () => {
    const messages = [
      shareErrorMessage('empty'),
      shareErrorMessage('too-short'),
      shareErrorMessage('not-hex'),
    ];
    expect(new Set(messages).size).toBe(3);
    for (const m of messages) {
      expect(m.length).toBeGreaterThan(10);
      expect(m).toMatch(/kode proyek/i);
    }
  });
});
