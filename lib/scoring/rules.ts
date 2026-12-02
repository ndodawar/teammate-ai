import { Member, Task, SkillLevelMap, SkillTag } from './types';
import { WORKLOAD_CAP_MULTIPLIER, SKILL_TAXONOMY } from './constants';

export function checkR1(member: Member): boolean {
  return member.capacity > 0;
}

/**
 * T-1.02: vocabulary the profile form suggests, mapped to taxonomy tags.
 *
 * The profile screen is a FREE-TEXT input (`member-profile-client.tsx`) whose
 * placeholder literally reads "Contoh: Frontend, Python, Desain UI". A user who
 * follows that advice stores labels that no taxonomy tag can ever equal, so
 * `skillLevelFor` returned 0 for every tag, R3 rejected every member, and all
 * tasks rendered as "Belum ada anggota yang memenuhi kemampuan minimum".
 *
 * This is deliberately NOT free-form semantic matching: every entry is an exact
 * phrase a user types for a tag that already exists in `SKILL_TAXONOMY`. Level
 * thresholds are untouched — a member whose only label resolves here still has
 * to hold that skill at level >= 3 to pass R3, exactly as before.
 *
 * Keys and values are compared AFTER `normalizeSkillName`, so capitalisation and
 * separators never matter. When two labels resolve to the same tag the highest
 * level wins (`canonicalSkills`), so an alias can only ever add a real ability,
 * never invent one.
 */
const SKILL_ALIASES: Readonly<Record<string, SkillTag>> = {
  // Frontend / backend
  frontend: 'pemrograman frontend',
  'front end': 'pemrograman frontend',
  'web frontend': 'pemrograman frontend',
  backend: 'pemrograman backend',
  'back end': 'pemrograman backend',
  'web backend': 'pemrograman backend',
  python: 'pemrograman backend',
  'python backend': 'pemrograman backend',
  // Data
  'machine learning': 'data dan machine learning',
  ml: 'data dan machine learning',
  'data science': 'data dan machine learning',
  'data mining': 'data dan machine learning',
  // Interface design
  'desain ui': 'desain antarmuka',
  'ui design': 'desain antarmuka',
  'ui ux': 'desain antarmuka',
  'desain ui ux': 'desain antarmuka',
  'ux design': 'desain antarmuka',
  // Research and academic writing
  riset: 'riset literatur',
  'literature review': 'riset literatur',
  'tinjauan pustaka': 'riset literatur',
  penulisan: 'penulisan akademik',
  'academic writing': 'penulisan akademik',
  // Systems, testing, delivery
  'system design': 'desain sistem',
  arsitektur: 'desain sistem',
  testing: 'pengujian',
  qa: 'pengujian',
  'quality assurance': 'pengujian',
  coordinator: 'koordinasi',
  'project management': 'koordinasi',
};

/**
 * T-1.02: tags that accept a one-way prefix match.
 *
 * A user writes "Penulisan" for "penulisan akademik". Listing this pair
 * explicitly keeps the rule honest: matching is still EXACT equality (no fuzzy
 * or substring matching), the prefix may only be shorter than the tag and must
 * be at least 5 characters long, and it can never credit a different skill —
 * "penulisan" is not a prefix of "presentasi", and a typo like "Penulisan
 * Akademikx" correctly still fails.
 *
 * Adding a tag here is a data decision, never a loosening of R3: the level
 * threshold is applied to the resolved tag unchanged.
 */
const SKILL_PREFIX_TAGS: ReadonlyArray<readonly [prefix: string, tag: SkillTag]> = [
  ['penulisan', 'penulisan akademik'],
];

const MIN_PREFIX_LENGTH = 5;

/** The spelling-only key: case and separators removed, no taxonomy mapping. */
function spellingKey(raw: string): string {
  /*
   * The final `.trim()` is load-bearing. Collapsing separators can create a new
   * trailing space that the leading `trim()` never saw: "koordinasi_" became
   * "koordinasi " and therefore stopped matching "koordinasi". Trimming after
   * the collapse means a trailing underscore, hyphen or run of spaces cannot
   * make one skill look like two.
   */
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, ' ').trim();
}

/**
 * The taxonomy tag a stored label denotes, or null when it denotes none.
 *
 * Order: exact taxonomy tag, then explicit alias, then the guarded prefix list.
 * Returning null is a normal outcome — it means "this label is not a skill the
 * engine knows", which is why `unmatchedSkillNames` still reports it to the
 * profile screen instead of silently pretending the member has nothing.
 *
 * Uses `spellingKey`, never `normalizeSkillName`: the latter calls this one, and
 * going through it here recurses forever.
 */
export function resolveTaxonomyTag(raw: string): SkillTag | null {
  const key = spellingKey(raw);
  if (!key) return null;

  // 1. Exact taxonomy tag (normalised, so case/separators already do not matter).
  for (const tag of SKILL_TAXONOMY) {
    if (spellingKey(tag) === key) return tag;
  }

  // 2. Explicit alias ("Frontend" -> "pemrograman frontend").
  const alias = SKILL_ALIASES[key];
  if (alias) return alias;

  // 3. Guarded prefix ("penulisan" -> "penulisan akademik"), shorter prefix only.
  if (key.length >= MIN_PREFIX_LENGTH) {
    for (const [prefix, tag] of SKILL_PREFIX_TAGS) {
      /*
       * The declared prefix is compared explicitly. Without this the guard would
       * accept ANY leading word of a listed tag, so adding a second entry would
       * silently admit labels nobody listed — a looseness R3 must not inherit.
       */
      if (key !== spellingKey(prefix)) continue;
      const tagKey = spellingKey(tag);
      if (key !== tagKey && tagKey.startsWith(`${key} `)) return tag;
    }
  }

  return null;
}

/**
 * T-ROOT-CAUSE-03 / T-1.02: the canonical form of a skill name.
 *
 * Members store skills as free text (the profile form is a plain input whose
 * placeholder suggests "Frontend, Python, Desain UI"), while a task's
 * `required_skills` is validated against `SKILL_TAXONOMY`. Every lookup used to
 * be an exact string comparison, so "Penulisan Akademik", "penulisan_akademik"
 * and "penulisan  akademik" were three different skills that matched nothing.
 * The result was a score whose S component was silently 0 while the member held
 * the skill at level 5 — and, when nobody matched, an R3 warning that looked
 * like missing ability rather than a spelling difference.
 *
 * T-1.02: spelling is only half of it. A user who types "Frontend" or
 * "Penulisan" is not making a spelling mistake, they are using a different word
 * for the same skill — so the key also passes through `resolveTaxonomyTag`. A
 * label that still resolves to nothing keeps its own normalised key, which is
 * what lets the roster tell the user it will not match any task requirement.
 *
 * Normalising here, not at the input, keeps the stored data as the user wrote
 * it and fixes every reader at once: R3, S, M, the explanation and the export
 * all resolve names through this function.
 */
export function normalizeSkillName(raw: string): string {
  const key = spellingKey(raw);
  const tag = resolveTaxonomyTag(key);
  return tag ?? key;
}

/**
 * The member's skill map keyed by normalized name, so a taxonomy tag and a
 * hand-typed label meet in the middle. Built on demand rather than cached,
 * because rosters are small and a stale cache would be worse than the cost.
 *
 * When two stored labels normalize to the same skill, the highest level wins:
 * a real ability must not be lost to a duplicate row.
 */
export function canonicalSkills(member: Member): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [rawName, level] of Object.entries(member.skills ?? {})) {
    if (typeof level !== 'number' || !Number.isFinite(level)) continue;
    const key = normalizeSkillName(rawName);
    if (!key) continue;
    if (out[key] === undefined || level > out[key]) out[key] = level;
  }
  return out;
}

/** The level this member holds for a task's required skill, 0 when absent. */
export function skillLevelFor(member: Member, skill: string): number {
  const skills = canonicalSkills(member);
  const direct = skills[normalizeSkillName(skill)];
  if (direct !== undefined) return direct;

  /*
   * T-1.02: a resolved tag can also be reached from a label that does NOT
   * resolve, and that must never credit the tag.
   *
   * Every member label is keyed by `normalizeSkillName`, which now maps aliases
   * onto their tag. Two distinct labels can therefore collapse onto one key —
   * a user may legitimately hold "Machine Learning" (an alias of "data dan
   * machine learning") and also type a stray "data dan machine learning x". The
   * map cannot represent two different abilities under one key without losing
   * one of them, so the value for a key is only trusted when EVERY label that
   * produced it actually resolves to that same tag. A key shared by a resolving
   * and a non-resolving label is treated as unknown: better to say "no level"
   * than to credit an ability the user may not have.
   */
  const key = normalizeSkillName(skill);
  if (!skills[key]) return 0;
  const sources = Object.keys(member.skills ?? {}).filter((raw) => normalizeSkillName(raw) === key);
  const allResolve = sources.length > 0 && sources.every((raw) => resolveTaxonomyTag(raw) !== null);
  return allResolve ? skills[key] : 0;
}

/** True when a stored label resolves to a known taxonomy tag. */
export function isTaxonomySkill(raw: string): raw is SkillTag {
  return resolveTaxonomyTag(raw) !== null;
}

/**
 * Skills the member has stored that no taxonomy tag accounts for.
 *
 * T-1.02: this goes through `resolveTaxonomyTag`, so a label the engine can now
 * match ("Frontend", "Penulisan", "Python") is no longer reported as unusable —
 * the profile warning and the assignment engine finally agree on what matches.
 */
export function unmatchedSkillNames(member: Member): string[] {
  return Object.keys(member.skills ?? {}).filter((raw) => resolveTaxonomyTag(raw) === null);
}

/** Convenience for the UI: a member's skills with taxonomy names restored. */
export function normalizedSkillMap(member: Member): SkillLevelMap {
  const out: SkillLevelMap = {};
  for (const tag of SKILL_TAXONOMY) {
    const level = skillLevelFor(member, tag);
    if (level > 0) out[tag] = level;
  }
  return out;
}

export function checkR2(member: Member, task: Task, currentLoad: number, idealLoad: number): boolean {
  const newLoad = currentLoad + task.estimated_hours;
  const maxAllowed = idealLoad * WORKLOAD_CAP_MULTIPLIER;
  return newLoad <= maxAllowed && newLoad <= member.capacity;
}

export function checkR3(task: Task, members: Member[]): Member[] {
  // R3: Jika ada anggota dengan minimal satu skill wajib berlevel 3 atau lebih, hanya anggota tersebut yang menjadi kandidat.
  // T-1.01: jika TIDAK ADA yang memenuhi, pool kandidat KOSONG — anggota yang
  // gagal R3 tidak pernah menjadi kandidat, dan tugas tidak mendapat
  // penanggung jawab (peringatan r3_no_candidate yang menjelaskan sebabnya).
  return members.filter(member => {
    if (task.required_skills.length === 0) return true;
    return task.required_skills.some(skill => skillLevelFor(member, skill) >= 3);
  });
}

/**
 * True when the task actually has an R3-qualified member.
 *
 * T-1.01: `checkR3` now returns an EMPTY pool when nobody qualifies, so this
 * predicate and that pool agree by construction. It is kept as the named check
 * for "does this task have any R3 candidate at all", which the assignment loop
 * uses to decide between ranking a pool and leaving the task unassigned.
 */
export function hasQualifiedMember(task: Task, members: Member[]): boolean {
  if (task.required_skills.length === 0) return true;
  return members.some(member =>
    task.required_skills.some(skill => skillLevelFor(member, skill) >= 3)
  );
}

export function checkR4(assignmentsCount: number): boolean {
  return assignmentsCount === 1;
}

export function checkR5(isLocked: boolean): boolean {
  return isLocked;
}
