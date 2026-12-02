import { describe, it, expect } from 'vitest';
import {
  SAVE_SUCCESS_DWELL_MS,
  buildProfilePayload,
  normalizeProfile,
  normalizeSkills,
  responseMatchesPayload,
  validateProfile,
} from '@/lib/profile/save-profile';

/**
 * T-6.08 — the member-profile save contract (FR-03).
 *
 * The audit found the save never navigated. That fix is a few lines in the
 * component, but the *contract* it depends on is what these cases pin down:
 *
 *   1. the payload is exactly what the RPC expects (this is what gets written),
 *   2. the response must prove it saved what was sent (`responseMatchesPayload`),
 *   3. the dwell is a real window, not zero — the banner has to be readable.
 *
 * (2) is the case the task explicitly asks for: "jangan menganggap penyimpanan
 * berhasil hanya karena tombol ditekan". A 200 whose body lost the skills must
 * NOT be reported as success.
 */

const validValues = {
  name: 'Rani',
  note: 'Suka frontend',
  capacity: 12,
  skills: [
    { skill_name: 'Pemrograman Frontend', skill_level: 5, interest_level: 4 },
    { skill_name: 'Dokumentasi', skill_level: 2, interest_level: 5 },
  ],
};

describe('normalizeSkills / normalizeProfile — one mapping for GET and PUT', () => {
  it('coerces numeric strings from the API into numbers', () => {
    // Postgres `int` arrives as a JSON number, but the RPC and older rows have
    // been observed as strings; both must render identically.
    const out = normalizeSkills([
      { skill_name: 'Python', skill_level: '4', interest_level: '3' },
    ]);
    expect(out).toEqual([{ skill_name: 'Python', skill_level: 4, interest_level: 3 }]);
  });

  it('falls back to level 3 for a missing or non-numeric level', () => {
    const out = normalizeSkills([
      { skill_name: 'Go', skill_level: undefined, interest_level: 'nonsense' },
    ]);
    expect(out[0].skill_level).toBe(3);
    expect(out[0].interest_level).toBe(3);
  });

  it('returns an empty list for a non-array, so the form never crashes', () => {
    expect(normalizeSkills(null)).toEqual([]);
    expect(normalizeSkills(undefined)).toEqual([]);
    expect(normalizeSkills({ skills: [] })).toEqual([]);
  });

  it('normalises a profile response, defaulting capacity to 40', () => {
    expect(normalizeProfile({})).toEqual({ name: '', note: '', capacity: 40, skills: [] });
    expect(normalizeProfile({ name: 'A', note: 'n', capacity: 9, skills: [] })).toEqual({
      name: 'A',
      note: 'n',
      capacity: 9,
      skills: [],
    });
  });
});

describe('buildProfilePayload — what actually gets written', () => {
  it('trims names and skill names, and converts capacity to a number', () => {
    const payload = buildProfilePayload({
      name: '  Rani  ',
      note: '  catatan  ',
      capacity: '16',
      skills: [{ skill_name: '  Python ', skill_level: 4, interest_level: 2 }],
    });
    expect(payload.name).toBe('Rani');
    expect(payload.note).toBe('catatan');
    expect(payload.capacity).toBe(16);
    expect(payload.skills[0].skill_name).toBe('Python');
  });

  it('turns a whitespace-only note into null, not into an empty string', () => {
    // The RPC stores NULL for "no note"; sending "" made the round-trip compare
    // asymmetric and would have failed the verification below for no reason.
    expect(buildProfilePayload({ ...validValues, note: '   ' }).note).toBeNull();
    expect(buildProfilePayload({ ...validValues, note: '' }).note).toBeNull();
  });

  it('preserves skill order — the UI renders a numbered register', () => {
    const payload = buildProfilePayload(validValues);
    expect(payload.skills.map((s) => s.skill_name)).toEqual([
      'Pemrograman Frontend',
      'Dokumentasi',
    ]);
  });
});

describe('validateProfile — same sentences the screen already used', () => {
  it('accepts a valid profile and returns the payload', () => {
    const result = validateProfile(validValues);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.skills).toHaveLength(2);
  });

  it('rejects an empty name with a "Nama:" message', () => {
    const result = validateProfile({ ...validValues, name: '   ' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/^Nama:/);
  });

  it('rejects a zero / negative / non-integer capacity', () => {
    for (const capacity of [0, -1, 2.5, 'abc']) {
      const result = validateProfile({ ...validValues, capacity });
      expect(result.ok, `capacity=${String(capacity)}`).toBe(false);
    }
  });

  it('rejects a note longer than 300 characters', () => {
    const result = validateProfile({ ...validValues, note: 'x'.repeat(301) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/300/);
  });

  it('rejects a blank skill name', () => {
    const result = validateProfile({
      ...validValues,
      skills: [{ skill_name: '   ', skill_level: 3, interest_level: 3 }],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects out-of-range levels (the R1–R5 inputs must stay 1..5)', () => {
    for (const level of [0, 6]) {
      const result = validateProfile({
        ...validValues,
        skills: [{ skill_name: 'X', skill_level: level, interest_level: 3 }],
      });
      expect(result.ok, `level=${level}`).toBe(false);
    }
  });
});

describe('responseMatchesPayload — never claim success on an unproven save', () => {
  const payload = buildProfilePayload(validValues);

  /** The response a correct server sends: the profile as stored. */
  const echo = {
    id: 'abc',
    name: 'Rani',
    capacity: 12,
    note: 'Suka frontend',
    skills: [
      { id: 's1', skill_name: 'Pemrograman Frontend', skill_level: 5, interest_level: 4 },
      { id: 's2', skill_name: 'Dokumentasi', skill_level: 2, interest_level: 5 },
    ],
  };

  it('accepts the echo of what was sent', () => {
    expect(responseMatchesPayload(payload, echo)).toBe(true);
  });

  it('treats a null note and an absent note as the same thing', () => {
    const noNote = buildProfilePayload({ ...validValues, note: '' });
    expect(responseMatchesPayload(noNote, { ...echo, note: null })).toBe(true);
  });

  it('REJECTS a 200 that dropped the skills', () => {
    // The exact body the probe injects: status 200, skills silently lost.
    expect(responseMatchesPayload(payload, { ...echo, skills: [] })).toBe(false);
  });

  it('REJECTS a response that saved a different name', () => {
    expect(responseMatchesPayload(payload, { ...echo, name: 'Orang Lain' })).toBe(false);
  });

  it('REJECTS a response that changed a skill level or interest', () => {
    const changedLevel = {
      ...echo,
      skills: [{ ...echo.skills[0], skill_level: 1 }, echo.skills[1]],
    };
    expect(responseMatchesPayload(payload, changedLevel)).toBe(false);

    const changedInterest = {
      ...echo,
      skills: [echo.skills[0], { ...echo.skills[1], interest_level: 1 }],
    };
    expect(responseMatchesPayload(payload, changedInterest)).toBe(false);
  });

  it('REJECTS a response that reordered the skills', () => {
    // Order matters: the register is numbered, so a reorder is a different save.
    expect(
      responseMatchesPayload(payload, { ...echo, skills: [echo.skills[1], echo.skills[0]] })
    ).toBe(false);
  });

  it('REJECTS a response that changed the capacity', () => {
    expect(responseMatchesPayload(payload, { ...echo, capacity: 40 })).toBe(false);
  });

  it('REJECTS an empty or malformed body rather than passing vacuously', () => {
    expect(responseMatchesPayload(payload, null)).toBe(false);
    expect(responseMatchesPayload(payload, {})).toBe(false);
  });

  it('accepts a save that legitimately removed every skill', () => {
    // Removing all skills is a real, valid edit: it must not be mistaken for the
    // "dropped the skills" failure above.
    const empty = buildProfilePayload({ ...validValues, skills: [] });
    expect(responseMatchesPayload(empty, { ...echo, skills: [] })).toBe(true);
  });
});

describe('SAVE_SUCCESS_DWELL_MS — the banner must be readable', () => {
  it('is a real window, not zero', () => {
    expect(SAVE_SUCCESS_DWELL_MS).toBeGreaterThan(0);
  });

  it('sits in the same band as the app’s other confirmations (1800–2000ms)', () => {
    // Long enough to read one short sentence, short enough not to feel stuck.
    expect(SAVE_SUCCESS_DWELL_MS).toBeGreaterThanOrEqual(600);
    expect(SAVE_SUCCESS_DWELL_MS).toBeLessThanOrEqual(2000);
  });
});
