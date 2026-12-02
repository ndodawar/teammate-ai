import { describe, expect, it } from 'vitest';
import { globalAssign } from '@/lib/scoring/assign';
import { DEFAULT_WEIGHTS } from '@/lib/scoring/constants';
import type { Member, Task } from '@/lib/scoring/types';
import { proposalToPayload, type TaskProposal } from '@/app/p/[code]/tasks/task-proposal';

/*
 * T-6.09, integration point 9 and the last acceptance bullet:
 * "Tugas terkonfirmasi masuk ke scoring engine" — with R1–R5 and the score
 * formula untouched.
 *
 * A confirmed proposal comes back from the API as a `tasks` row. This test runs
 * the real mapping (`proposalToPayload`, the same object the confirm button sends)
 * through the real `globalAssign`, to show that a generated task needs no special
 * path into scoring and that the AI's effort/skill output is consumed as ordinary
 * input rather than influencing the algorithm.
 *
 * Sizing note: R2 caps a member at 1.25 x ideal load, where ideal load is the
 * project's total hours divided by the roster. A single 10-hour task in a
 * two-person project therefore has a 6.25-hour cap and is correctly left
 * unassigned — for a generated task exactly as for a hand-written one. The plans
 * below use several tasks so the caps are reachable, which is what a real
 * template produces anyway.
 */

const MEMBERS: Member[] = [
  {
    id: 'm-front',
    name: 'Rani',
    skills: { 'pemrograman frontend': 4, 'desain antarmuka': 3, pengujian: 3 },
    capacity: 60,
  },
  {
    id: 'm-back',
    name: 'Budi',
    // T-1.01: `pengujian` must reach level 3, otherwise the generated testing
    // task has no R3-qualified member and is (correctly) left unassigned — this
    // fixture is about a confirmed proposal reaching the engine, not about R3.
    skills: { 'pemrograman backend': 5, 'desain sistem': 4, pengujian: 3 },
    capacity: 60,
  },
];

function proposal(overrides: Partial<TaskProposal> = {}): TaskProposal {
  return {
    key: 'g0-0',
    title: 'Membangun halaman katalog produk',
    description: 'Menampilkan daftar produk dengan filter kategori.',
    required_skills: ['pemrograman frontend'],
    effort: 3,
    estimated_hours: '10',
    origin: 'ai',
    ...overrides,
  };
}

function confirmedTask(item: TaskProposal, id: string): Task {
  const payload = proposalToPayload(item);
  return {
    id,
    title: payload.title,
    description: payload.description,
    difficulty: payload.effort,
    estimated_hours: payload.estimated_hours,
    // The scoring engine's Task carries SkillTag[]; the Zod schema already
    // guarantees every generated skill is in the taxonomy.
    required_skills: payload.required_skills as Task['required_skills'],
  };
}

/** Stands in for the embedding step; a generated task gets no shortcut around it. */
const COSINE = {
  t1: { 'm-front': 0.82, 'm-back': 0.31 },
  t2: { 'm-front': 0.24, 'm-back': 0.79 },
  t3: { 'm-front': 0.66, 'm-back': 0.61 },
};

const PLAN = [
  proposal({ key: 'g0-0' }),
  proposal({
    key: 'g0-1',
    title: 'Membangun API pesanan',
    description: 'Endpoint pembuatan dan pelacakan pesanan.',
    required_skills: ['pemrograman backend'],
    estimated_hours: '12',
  }),
  proposal({
    key: 'g0-2',
    title: 'Menguji alur transaksi',
    description: 'Menguji pembuatan pesanan dari keranjang sampai pembayaran.',
    required_skills: ['pengujian'],
    estimated_hours: '8',
  }),
];

describe('tugas terkonfirmasi masuk ke scoring engine', () => {
  it('melempar error yang sama bila embedding belum ada, seperti tugas manual', () => {
    // Pre-existing contract, asserted so a future change cannot give generated
    // tasks a bypass the rest of the product does not have.
    const tasks = PLAN.map((item, index) => confirmedTask(item, `t${index + 1}`));
    expect(() => globalAssign(tasks, MEMBERS)).toThrow(/Embedding missing/);
  });

  it('menghasilkan penugasan untuk tugas yang berasal dari usulan AI', () => {
    const tasks = PLAN.map((item, index) => confirmedTask(item, `t${index + 1}`));
    const result = globalAssign(tasks, MEMBERS, [], { cosineMap: COSINE });

    expect(result.assignments).toHaveLength(3);
    // Every confirmed task reached the engine and got an owner: nothing was
    // dropped on the way from proposal to scoring.
    expect(result.assignments.every((a) => a.primaryMemberId !== '')).toBe(true);
  });

  it('skill hasil usulan menentukan anggota yang dipilih, bukan pilihan AI', () => {
    const tasks = PLAN.map((item, index) => confirmedTask(item, `t${index + 1}`));
    const result = globalAssign(tasks, MEMBERS, [], { cosineMap: COSINE });

    const byTask = Object.fromEntries(result.assignments.map((a) => [a.taskId, a.primaryMemberId]));
    // The frontend task goes to the frontend member and the backend task to the
    // backend member because the ENGINE scored them that way — there is no field
    // in the proposal that names a member.
    expect(byTask.t1).toBe('m-front');
    expect(byTask.t2).toBe('m-back');
  });

  it('R4: satu tugas hanya punya satu pemilik utama', () => {
    const tasks = PLAN.map((item, index) => confirmedTask(item, `t${index + 1}`));
    const result = globalAssign(tasks, MEMBERS, [], { cosineMap: COSINE });

    for (const assignment of result.assignments) {
      expect(typeof assignment.primaryMemberId).toBe('string');
      if (assignment.alternativeMemberId) {
        expect(assignment.alternativeMemberId).not.toBe(assignment.primaryMemberId);
      }
    }
  });

  it('tidak mengubah rumus skor: bobot K/S/C/M tetap 0.40/0.30/0.20/0.10', () => {
    const tasks = PLAN.map((item, index) => confirmedTask(item, `t${index + 1}`));
    const result = globalAssign(tasks, MEMBERS, [], { cosineMap: COSINE });
    const { K, S, C, M } = DEFAULT_WEIGHTS;

    for (const assignment of result.assignments) {
      for (const candidate of Object.values(assignment.scores)) {
        const { breakdown } = candidate;
        // Components are rounded to 4dp by computeScore, so recompute from the
        // published weights with the same precision.
        const expected = Number(
          (K * breakdown.K + S * breakdown.S + C * breakdown.C + M * breakdown.M).toFixed(4)
        );
        expect(breakdown.total).toBeCloseTo(expected, 3);
      }
    }
  });

  it('AI tidak memilih anggota: usulan tidak membawa field penugasan apa pun', () => {
    const payload = proposalToPayload(PLAN[0]);
    expect(payload).not.toHaveProperty('member_id');
    expect(payload).not.toHaveProperty('assignee');
    expect(payload).not.toHaveProperty('recommended_member');
    expect(Object.keys(payload).sort()).toEqual([
      'description',
      'effort',
      'estimated_hours',
      'locked',
      'required_skills',
      'source',
      'title',
    ]);
  });

  it('R5: tugas terkunci tetap di anggota yang sama meski beban melampaui batas', () => {
    const tasks = [confirmedTask(proposal({ estimated_hours: '10' }), 't1')];
    const existing = [
      { taskId: 't1', primaryMemberId: 'm-front', isLocked: true, scores: {} },
    ];
    const result = globalAssign(tasks, MEMBERS, existing, { cosineMap: COSINE });

    expect(result.assignments[0].primaryMemberId).toBe('m-front');
    expect(result.assignments[0].isLocked).toBe(true);
  });
});
