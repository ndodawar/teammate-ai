import { describe, expect, it } from 'vitest';
import {
  emptyProposal,
  isValidProposalHours,
  proposalToPayload,
  proposalsFromGenerated,
  reviewListStatus,
  toggleProposalSkill,
  validateProposal,
  type TaskProposal,
} from '@/app/p/[code]/tasks/task-proposal';

/*
 * T-6.09 — the review list the user edits before anything is saved.
 *
 * These assertions exist because the task's acceptance criteria name the editing
 * behaviour explicitly (point 7 and 10): the user must be able to edit a title, a
 * description, add a row, remove a row, and correct skills/effort — and a proposal
 * must not reach the server in a state the server would reject.
 */

function proposal(overrides: Partial<TaskProposal> = {}): TaskProposal {
  return {
    key: 'g0-0',
    title: 'Merancang skema database',
    description: 'Menyusun tabel dan relasi.',
    required_skills: ['desain sistem'],
    effort: 3,
    estimated_hours: '8',
    origin: 'ai',
    ...overrides,
  };
}

describe('proposalsFromGenerated', () => {
  it('maps the provider payload into editable rows without saving anything', () => {
    const rows = proposalsFromGenerated(
      [
        {
          title: 'Riset kebutuhan',
          description: 'Wawancara pengguna.',
          required_skills: ['riset literatur'],
          effort: 2,
          estimated_hours: 6,
        },
      ],
      'g0'
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: 'g0-0',
      title: 'Riset kebutuhan',
      effort: 2,
      estimated_hours: '6',
      origin: 'ai',
    });
    // No id is invented: a proposal is not a task row yet.
    expect(rows[0]).not.toHaveProperty('id');
  });

  it('produces unique keys across two generations', () => {
    const first = proposalsFromGenerated(
      [{ title: 'A', description: 'a', required_skills: ['pengujian'], effort: 1, estimated_hours: 1 }],
      'g0'
    );
    const second = proposalsFromGenerated(
      [{ title: 'B', description: 'b', required_skills: ['pengujian'], effort: 1, estimated_hours: 1 }],
      'g1'
    );
    expect(first[0].key).not.toBe(second[0].key);
  });
});

describe('validateProposal', () => {
  it('accepts a complete row', () => {
    expect(validateProposal(proposal()).ok).toBe(true);
  });

  it.each([
    ['empty title', { title: '   ' }, 'Judul tugas wajib diisi.'],
    ['empty description', { description: '' }, 'Deskripsi tugas wajib diisi.'],
    ['no skill', { required_skills: [] }, 'Pilih minimal satu keterampilan.'],
    ['effort 0', { effort: 0 }, 'Effort harus bilangan bulat 1 sampai 5.'],
    ['effort 6', { effort: 6 }, 'Effort harus bilangan bulat 1 sampai 5.'],
    ['blank hours', { estimated_hours: '' }, 'Estimasi jam harus bilangan bulat positif.'],
    ['zero hours', { estimated_hours: '0' }, 'Estimasi jam harus bilangan bulat positif.'],
    ['fractional hours', { estimated_hours: '2.5' }, 'Estimasi jam harus bilangan bulat positif.'],
  ])('blocks a row with %s', (_label, override, reason) => {
    const result = validateProposal(proposal(override as Partial<TaskProposal>));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(reason);
  });

  it('blocks a row whose title duplicates another row in the review list', () => {
    const rows = [proposal(), proposal({ key: 'g0-1', title: 'Merancang skema database.' })];
    expect(validateProposal(rows[1], rows).ok).toBe(false);
  });

  it('does not compare a row against its own key', () => {
    const rows = [proposal()];
    expect(validateProposal(rows[0], rows).ok).toBe(true);
  });

  it('does not treat an already-saved task as a duplicate', () => {
    // A user may legitimately add a task that repeats one already saved; the
    // duplicate rule is scoped to the review list.
    expect(validateProposal(proposal(), []).ok).toBe(true);
  });
});

describe('reviewListStatus', () => {
  it('counts confirmable and blocked rows', () => {
    const rows = [proposal(), proposal({ key: 'g0-1', title: '', description: '' })];
    expect(reviewListStatus(rows)).toEqual({ confirmable: 1, blocked: 1, allValid: false });
  });

  it('reports an empty list as not-all-valid so "save everything" is never offered', () => {
    expect(reviewListStatus([]).allValid).toBe(false);
  });
});

describe('editing helpers', () => {
  it('adds a skill and removes it again', () => {
    const added = toggleProposalSkill(proposal({ required_skills: [] }), 'pengujian');
    expect(added.required_skills).toEqual(['pengujian']);
    const removed = toggleProposalSkill(added, 'pengujian');
    expect(removed.required_skills).toEqual([]);
  });

  it('refuses a fifth skill, matching the server ceiling', () => {
    const full = proposal({ required_skills: ['pengujian', 'desain sistem', 'koordinasi', 'presentasi'] });
    expect(toggleProposalSkill(full, 'riset literatur').required_skills).toHaveLength(4);
  });

  it('creates an empty manual row the user can fill in', () => {
    const row = emptyProposal('m0');
    expect(row).toMatchObject({ key: 'm0', title: '', description: '', origin: 'manual' });
    expect(validateProposal(row).ok).toBe(false);
  });

  it.each([
    ['8', true],
    ['1', true],
    ['0', false],
    ['-3', false],
    ['1.5', false],
    ['', false],
    ['abc', false],
  ])('validates hours %s as %s', (value, expected) => {
    expect(isValidProposalHours(value)).toBe(expected);
  });
});

describe('proposalToPayload', () => {
  it('maps a proposal onto the existing taskSchema fields only', () => {
    const payload = proposalToPayload(
      proposal({ title: '  Riset pengguna  ', description: '  Wawancara.  ', estimated_hours: '6' })
    );
    expect(payload).toEqual({
      title: 'Riset pengguna',
      description: 'Wawancara.',
      effort: 3,
      estimated_hours: 6,
      required_skills: ['desain sistem'],
      locked: false,
      // The tasks.source CHECK constraint allows only template|manual; an AI
      // proposal is a confirmed template, not a new enum value.
      source: 'template',
    });
  });
});
