/**
 * T-6.09 — the review/edit state for AI-generated task proposals.
 *
 * Why this is a separate, pure module: the review rules (what counts as a usable
 * proposal, when the confirm action may fire, what the confirm action sends) are
 * product rules, not rendering. The repo's Vitest runs in the `node` environment
 * with no jsdom, so anything tested must be importable without React. The
 * component imports these helpers; the tests import the same helpers, which means
 * a test can never pass against a copy of the rule that drifted from the one the
 * user actually gets.
 *
 * The rules themselves come from the task (point 7 and 10):
 *   - the user may edit the title and the description,
 *   - the user may add a proposal and remove a proposal,
 *   - the user may review (and correct) skills and effort,
 *   - nothing is saved before the user confirms,
 *   - a proposal that would fail the server schema cannot be confirmed, so the
 *     client refuses before the round trip instead of surfacing a raw Zod message.
 */

export interface TaskProposal {
  /**
   * Client-side identity. The provider returns no id and none should be invented
   * server-side (a proposal is not a task row yet), so the page numbers them.
   */
  key: string;
  title: string;
  description: string;
  required_skills: string[];
  effort: number;
  estimated_hours: string;
  /** Where the proposal came from, so the register can label it honestly. */
  origin: 'ai' | 'manual';
}

/** The provider payload for one proposal, as returned by `generate_templates`. */
export interface GeneratedProposalPayload {
  title: string;
  description: string;
  required_skills: string[];
  effort: number;
  estimated_hours: number;
}

/**
 * Adapts the AI payload into editable rows.
 *
 * `prefix` keeps keys unique when a second generation is merged into the list; it
 * is supplied by the caller (a counter), never a random value, so two runs of the
 * same page produce the same keys and the behaviour is reproducible in a test.
 */
export function proposalsFromGenerated(
  tasks: GeneratedProposalPayload[],
  prefix: string
): TaskProposal[] {
  return tasks.map((task, index) => ({
    key: `${prefix}-${index}`,
    title: task.title,
    description: task.description,
    required_skills: [...task.required_skills],
    effort: task.effort,
    estimated_hours: String(task.estimated_hours),
    origin: 'ai' as const,
  }));
}

/** An empty row for "tambah tugas" inside the review list. */
export function emptyProposal(key: string): TaskProposal {
  return {
    key,
    title: '',
    description: '',
    required_skills: [],
    effort: 3,
    estimated_hours: '',
    origin: 'manual',
  };
}

export interface ProposalValidation {
  ok: boolean;
  /** First problem in reading order, or null when the row is confirmable. */
  reason: string | null;
}

/**
 * Mirrors the server contract in `taskSchema` + `GeneratedTaskSchema` closely
 * enough that a row passing here cannot be rejected by the route for a reason the
 * user could have been told about up front.
 *
 * The duplicate check is here too, and it compares against the OTHER proposals:
 * two identical rows in one review list would create two identical tasks, which is
 * exactly what the generation rules forbid. It is scoped to the review list, not
 * to tasks already saved, because a saved task and a new one with the same name
 * is a legitimate user decision (re-doing a piece of work).
 */
export function validateProposal(
  proposal: TaskProposal,
  others: TaskProposal[] = []
): ProposalValidation {
  const title = proposal.title.trim();
  const description = proposal.description.trim();

  if (title === '') return { ok: false, reason: 'Judul tugas wajib diisi.' };
  if (description === '') return { ok: false, reason: 'Deskripsi tugas wajib diisi.' };
  if (proposal.required_skills.length === 0) {
    return { ok: false, reason: 'Pilih minimal satu keterampilan.' };
  }
  if (proposal.required_skills.length > 4) {
    return { ok: false, reason: 'Maksimal empat keterampilan.' };
  }
  if (!Number.isInteger(proposal.effort) || proposal.effort < 1 || proposal.effort > 5) {
    return { ok: false, reason: 'Effort harus bilangan bulat 1 sampai 5.' };
  }
  if (!isValidProposalHours(proposal.estimated_hours)) {
    return { ok: false, reason: 'Estimasi jam harus bilangan bulat positif.' };
  }

  const key = titleKey(title);
  const clash = others.find((other) => other.key !== proposal.key && titleKey(other.title) === key);
  if (key && clash) {
    return { ok: false, reason: `Judul "${clash.title.trim()}" sudah ada di daftar usulan.` };
  }

  return { ok: true, reason: null };
}

/** Positive whole number of hours — the same rule the manual form uses. */
export function isValidProposalHours(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return false;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0;
}

/** Lowercase, alphanumerics only — the same comparison key the server uses. */
export function titleKey(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * The row the confirm action sends to `POST /api/projects/[code]/tasks`.
 *
 * `source: 'template'` and not a new value: the `tasks.source` column has a CHECK
 * constraint allowing only `template | manual` (migration 007). An AI proposal is
 * a template — reviewed and confirmed by the user — so it maps onto the existing
 * value. Inventing `'ai'` here would be rejected by the database.
 */
export function proposalToPayload(proposal: TaskProposal) {
  return {
    title: proposal.title.trim(),
    description: proposal.description.trim(),
    effort: proposal.effort,
    estimated_hours: Number(proposal.estimated_hours),
    required_skills: proposal.required_skills,
    locked: false,
    source: 'template' as const,
  };
}

/** A whole review list: every row must be confirmable for "use all" to be offered. */
export function reviewListStatus(proposals: TaskProposal[]): {
  confirmable: number;
  blocked: number;
  allValid: boolean;
} {
  let confirmable = 0;
  let blocked = 0;
  for (const proposal of proposals) {
    if (validateProposal(proposal, proposals).ok) confirmable++;
    else blocked++;
  }
  return { confirmable, blocked, allValid: proposals.length > 0 && blocked === 0 };
}

/**
 * Toggles a skill on a proposal, respecting the 4-skill ceiling enforced by the
 * server. Silently ignoring the 5th click would look broken, so the caller shows
 * the reason from `validateProposal`; this function simply refuses to add.
 */
export function toggleProposalSkill(proposal: TaskProposal, skill: string): TaskProposal {
  const has = proposal.required_skills.includes(skill);
  if (has) {
    return {
      ...proposal,
      required_skills: proposal.required_skills.filter((item) => item !== skill),
    };
  }
  if (proposal.required_skills.length >= 4) return proposal;
  return { ...proposal, required_skills: [...proposal.required_skills, skill] };
}
