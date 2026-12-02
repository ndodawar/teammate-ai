import { describe, it, expect } from 'vitest';
import { globalAssign } from '@/lib/scoring/assign';
import {
  checkR3,
  hasQualifiedMember,
  isTaxonomySkill,
  normalizeSkillName,
  normalizedSkillMap,
  resolveTaxonomyTag,
  skillLevelFor,
  unmatchedSkillNames,
} from '@/lib/scoring/rules';
import { SKILL_TAXONOMY } from '@/lib/scoring/types';
import type { Member, Task } from '@/lib/scoring/types';

/*
 * T-1.02 — "all tasks unassignable" caused by skill labels the engine could not
 * match.
 *
 * MEASURED CAUSE (real engine, five members, seven tasks): the profile form is a
 * free-text input whose placeholder reads "Contoh: Frontend, Python, Desain UI".
 * A user who follows it stores "Frontend"/"Backend"/"Penulisan", which are not
 * taxonomy tags. `normalizeSkillName` only folded case and separators, so those
 * labels normalized to themselves, `skillLevelFor` returned 0 for every tag, and
 * R3 rejected every member: every card read "Belum ada anggota yang memenuhi
 * kemampuan minimum" and every load stayed 0 h.
 *
 * The fix is vocabulary, not relaxation: a label the engine cannot equal still
 * has to resolve to a real tag, and R3 still demands that tag at level >= 3.
 */

const member = (id: string, name: string, capacity: number, skills: Record<string, number>): Member => ({
  id,
  name,
  capacity,
  skills: skills as Member['skills'],
});

const task = (id: string, hours: number, required: string[]): Task => ({
  id,
  title: `Tugas ${id}`,
  difficulty: 3,
  estimated_hours: hours,
  required_skills: required as Task['required_skills'],
});

/** Flat cosine so K cannot mask an R3 problem. */
function flatCosine(tasks: Task[], members: Member[]) {
  const map: Record<string, Record<string, number>> = {};
  for (const t of tasks) {
    map[t.id] = {};
    for (const m of members) map[t.id][m.id] = 0.6;
  }
  return map;
}

describe('T-1.02 — the same skill under a different spelling', () => {
  it('matches a task requirement written exactly like the taxonomy tag', () => {
    const m = member('m1', 'Rani', 20, { 'penulisan akademik': 5 });
    expect(skillLevelFor(m, 'penulisan akademik')).toBe(5);
  });

  it('ignores capitalisation, spaces, hyphens and underscores', () => {
    const spellings = [
      'Penulisan Akademik',
      'penulisan_akademik',
      'penulisan-akademik',
      'PENULISAN   AKADEMIK',
      '  penulisan_akademik  ',
      'Data Dan Machine_Learning',
    ];
    const expected = [
      'penulisan akademik',
      'penulisan akademik',
      'penulisan akademik',
      'penulisan akademik',
      'penulisan akademik',
      'data dan machine learning',
    ];
    spellings.forEach((raw, i) => expect(normalizeSkillName(raw)).toBe(expected[i]));

    const m = member('m1', 'Rani', 20, { 'Penulisan_Akademik': 4 });
    expect(skillLevelFor(m, 'penulisan akademik')).toBe(4);
  });

  it('keeps the member level exactly as stored', () => {
    const m = member('m1', 'Rani', 20, { 'Pengujian': 3, 'Riset Literatur': 5 });
    expect(skillLevelFor(m, 'pengujian')).toBe(3);
    expect(skillLevelFor(m, 'riset literatur')).toBe(5);
    // Highest level wins when two labels fold onto one skill.
    const dup = member('m2', 'Budi', 20, { 'pengujian': 2, 'Pengujian': 4 });
    expect(skillLevelFor(dup, 'pengujian')).toBe(4);
  });

  it('reports nothing as unusable once every label resolves', () => {
    const m = member('m1', 'Rani', 20, { Frontend: 4, 'Desain UI': 5, Penulisan: 3 });
    expect(unmatchedSkillNames(m)).toEqual([]);
    expect(isTaxonomySkill('Frontend')).toBe(true);
    expect(isTaxonomySkill('Penulisan')).toBe(true);
  });
});

describe('T-1.02 — labels the profile form suggests resolve to real tags', () => {
  const cases: Array<[label: string, tag: string]> = [
    // The form's own placeholder examples.
    ['Frontend', 'pemrograman frontend'],
    ['Python', 'pemrograman backend'],
    ['Desain UI', 'desain antarmuka'],
    // Other common short forms.
    ['Backend', 'pemrograman backend'],
    ['Machine Learning', 'data dan machine learning'],
    ['Data Science', 'data dan machine learning'],
    ['Testing', 'pengujian'],
    ['Riset', 'riset literatur'],
    ['Penulisan', 'penulisan akademik'],
  ];

  it.each(cases)('%s -> %s', (label, tag) => {
    expect(resolveTaxonomyTag(label)).toBe(tag);
  });

  it('resolves regardless of how the alias is typed', () => {
    for (const spelling of ['Front end', 'FRONT-END', 'front_end', 'frontend']) {
      expect(resolveTaxonomyTag(spelling)).toBe('pemrograman frontend');
    }
  });

  it('still refuses labels that denote no taxonomy skill', () => {
    // A misspelling of a real tag must NOT be silently accepted.
    expect(resolveTaxonomyTag('Penulisan Akademikx')).toBeNull();
    expect(resolveTaxonomyTag('Fronetnd')).toBeNull();
    expect(resolveTaxonomyTag('Javascript')).toBeNull();
    expect(resolveTaxonomyTag('')).toBeNull();
    expect(resolveTaxonomyTag('   ')).toBeNull();
    // Unknown labels keep their own key and are reported to the user.
    const m = member('m1', 'Rani', 20, { 'Fronetnd': 5 });
    expect(unmatchedSkillNames(m)).toEqual(['Fronetnd']);
    expect(skillLevelFor(m, 'pemrograman frontend')).toBe(0);
  });

  it('applies the prefix rule only to the prefix it declares', () => {
    /*
     * "penulisan" -> "penulisan akademik" is the single declared prefix. The
     * guard must compare against that declared string: an earlier version only
     * asked "is this a leading word of a listed tag", which would have admitted
     * any future entry's leading words without anyone listing them.
     */
    expect(resolveTaxonomyTag('penulisan')).toBe('penulisan akademik');
    expect(resolveTaxonomyTag('Penulisan')).toBe('penulisan akademik');
    // The second word is not a leading word.
    expect(resolveTaxonomyTag('akademik')).toBeNull();
    // A partial word is not the declared prefix either.
    expect(resolveTaxonomyTag('penulisa')).toBeNull();
    expect(resolveTaxonomyTag('penulisan aka')).toBeNull();
    expect(resolveTaxonomyTag('penulisan akademikx')).toBeNull();
    // Prefix matching is one-way: the longer tag never resolves to a shorter key.
    expect(resolveTaxonomyTag('penulisan akademik')).toBe('penulisan akademik');
  });

  it('never cross-credits one skill as another', () => {    // The pre-fix code credited "Koordinasi" to "presentasi"; it must not.
    const m = member('m1', 'Dewi', 20, { Koordinasi: 4 });
    expect(skillLevelFor(m, 'koordinasi')).toBe(4);
    expect(skillLevelFor(m, 'presentasi')).toBe(0);

    const onlyAcademicWriting = member('m2', 'Rani', 20, { 'Penulisan Akademik': 5 });
    expect(normalizedSkillMap(onlyAcademicWriting)).toEqual({ 'penulisan akademik': 5 });
  });
});

describe('T-1.02 — R3 keeps its level-3 minimum', () => {
  it('admits a member holding the required skill at level 3', () => {
    const t = task('t1', 4, ['pengujian']);
    const m = member('m1', 'Citra', 20, { Testing: 3 });
    expect(checkR3(t, [m])).toHaveLength(1);
    expect(hasQualifiedMember(t, [m])).toBe(true);
  });

  it('rejects the same member at level 2, even with a matching label', () => {
    const t = task('t1', 4, ['pengujian']);
    const m = member('m1', 'Citra', 20, { Testing: 2 });
    expect(checkR3(t, [m])).toHaveLength(0);
    expect(hasQualifiedMember(t, [m])).toBe(false);
  });

  it('requires at least ONE required skill at level >= 3, not all of them', () => {
    const t = task('t1', 4, ['pemrograman frontend', 'pemrograman backend']);
    // Frontend 3, backend 1: still qualified, because R3 is ".some".
    const m = member('m1', 'Citra', 20, { Frontend: 3, Backend: 1 });
    expect(checkR3(t, [m])).toHaveLength(1);
  });

  it('rejects a member whose labels resolve but levels are all below 3', () => {
    const t = task('t1', 4, ['penulisan akademik', 'riset literatur']);
    const m = member('m1', 'Rani', 20, { Penulisan: 2, Riset: 2 });
    expect(checkR3(t, [m])).toHaveLength(0);
  });

  it('a task without required skills admits everyone who passes R1', () => {
    const t = task('t1', 4, []);
    const m = member('m1', 'Rani', 20, {});
    expect(checkR3(t, [m])).toHaveLength(1);
  });

  it('does not let an unresolved label satisfy R3 through another tag', () => {
    // "Machine Learningx" is not an alias; it must not award "data dan machine
    // learning", so a task requiring that tag stays unassignable.
    const t = task('t1', 4, ['data dan machine learning']);
    const m = member('m1', 'Eko', 20, { 'Machine Learningx': 5 });
    expect(checkR3(t, [m])).toHaveLength(0);
  });
});

describe('T-1.02 — requiredSkills as the AI returns them', () => {
  it('matches taxonomy tags the AI produced against free-text member labels', () => {
    const aiTask = task('t6', 5, ['pemrograman frontend', 'pemrograman backend']);
    const members = [
      member('m1', 'Citra', 20, { Frontend: 4 }),
      member('m2', 'Budi', 20, { Python: 5 }),
      member('m3', 'Rani', 20, { Penulisan: 5 }),
    ];
    const pool = checkR3(aiTask, members).map((m) => m.name);
    expect(pool).toEqual(['Citra', 'Budi']);
    expect(pool).not.toContain('Rani');
  });
});

describe('T-1.02 — five members, three skills each', () => {
  /*
   * The reported roster shape: five members, three categories each, written the
   * way the profile form stores them, against seven tasks.
   */
  const members: Member[] = [
    member('m1', 'Rani', 20, { Penulisan: 5, Riset: 4, Presentasi: 3 }),
    member('m2', 'Budi', 20, { Backend: 5, 'Desain Sistem': 4, 'Machine Learning': 3 }),
    member('m3', 'Citra', 20, { Frontend: 4, 'Desain UI': 5, Testing: 3 }),
    member('m4', 'Dewi', 20, { Koordinasi: 4, Presentasi: 4, Penulisan: 3 }),
    member('m5', 'Eko', 20, { 'Data Science': 4, Backend: 3, 'Desain Sistem': 5 }),
  ];

  const tasks: Task[] = [
    task('t1', 4, ['riset literatur', 'penulisan akademik']),
    task('t2', 4, ['data dan machine learning', 'desain sistem']),
    task('t3', 4, ['penulisan akademik']),
    task('t5', 4, ['desain sistem']),
    task('t7', 3, ['pengujian', 'data dan machine learning']),
  ];

  it('every task finds at least one R3-qualified member', () => {
    for (const t of tasks) {
      expect(hasQualifiedMember(t, members), `${t.id} has no candidate`).toBe(true);
      expect(checkR3(t, members).length).toBeGreaterThan(0);
    }
  });

  it('assigns owners instead of leaving every task without one', () => {
    const result = globalAssign(tasks, members, [], { cosineMap: flatCosine(tasks, members) });
    const assigned = result.assignments.filter((a) => a.primaryMemberId !== '');
    // Before the fix every one of these was empty with r3_no_candidate.
    expect(assigned.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => w.code === 'r3_no_candidate')).toBe(false);
    // The load actually moves off zero for the members who took work.
    const totalLoad = Object.values(result.memberLoads).reduce((a, b) => a + b, 0);
    expect(totalLoad).toBeGreaterThan(0);
  });

  it('still leaves a task unassigned when nobody meets R3 at level 3', () => {
    // Nobody holds "pengujian"; the task must stay without an owner.
    const t = task('t9', 2, ['pengujian']);
    const weakRoster = [
      member('w1', 'Ani', 20, { Testing: 2 }),
      member('w2', 'Budi', 20, { Penulisan: 5 }),
    ];
    const result = globalAssign([t], weakRoster, [], { cosineMap: flatCosine([t], weakRoster) });
    expect(result.assignments[0].primaryMemberId).toBe('');
    expect(result.warnings.some((w) => w.code === 'r3_no_candidate')).toBe(true);
  });

  it('does not let R3 rescue a member who fails R1 or R2', () => {
    const roster = [
      // Skill perfect, but zero available hours -> R1 fails.
      member('z1', 'Zero', 0, { Frontend: 5 }),
      // Skill perfect, but capacity 1 h for an 8 h task -> R2 fails.
      member('z2', 'Small', 1, { Frontend: 5 }),
    ];
    const t = task('t1', 8, ['pemrograman frontend']);
    const result = globalAssign([t], roster, [], { cosineMap: flatCosine([t], roster) });
    expect(result.assignments[0].primaryMemberId).toBe('');
  });
});

describe('T-1.02 — the taxonomy itself is unchanged', () => {
  it('still has exactly the ten documented tags', () => {
    expect(SKILL_TAXONOMY).toHaveLength(10);
  });

  it('every taxonomy tag still resolves to itself', () => {
    for (const tag of SKILL_TAXONOMY) {
      expect(resolveTaxonomyTag(tag)).toBe(tag);
    }
  });
});
