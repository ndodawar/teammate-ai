import { describe, it, expect } from 'vitest';
import { globalAssign } from '@/lib/scoring/assign';
import { DEFAULT_WEIGHTS, WORKLOAD_CAP_MULTIPLIER } from '@/lib/scoring/constants';
import type { Member, Task, SkillLevelMap } from '@/lib/scoring/types';
import { summarise, type TaskCardData } from '@/components/recommendations/result-dashboard';
import { allocationBreakdown } from '@/components/recommendations/allocation-ring';

/**
 * T-MATRIX-VISUAL-01 TAHAP 6 + 8 — the charts must read the engine, not a
 * second opinion.
 *
 * These tests exercise the pure functions that feed the new charts against a
 * real `globalAssign` run, not a hand-written fixture. A fixture would prove the
 * chart agrees with my arithmetic, which is the one thing in this codebase that
 * has repeatedly been wrong (nine times during the hardening campaign). A real
 * run proves the chart agrees with the engine.
 */

function member(id: string, name: string, capacity: number, skills: SkillLevelMap): Member {
  return { id, name, capacity, skills };
}

function task(id: string, title: string, hours: number, requiredSkills: Task['required_skills']): Task {
  return { id, title, description: `${title} deskripsi`, estimated_hours: hours, difficulty: 3, required_skills: requiredSkills };
}

/** The engine refuses to score a pair with no embedding; a flat map keeps K real. */
function cos(taskList: Task[], memberList: Member[], value = 0.6) {
  const map: Record<string, Record<string, number>> = {};
  for (const t of taskList) {
    map[t.id] = {};
    for (const m of memberList) map[t.id][m.id] = value;
  }
  return map;
}

/**
 * A roster large enough that the R2 ceiling (1,25 x total / members passed down)
 * is not tighter than the task itself. Two members and one 2-hour task gives an
 * ideal of 1 and a cap of 1,25, making the task impossible for everyone — a
 * mistake that has invalidated earlier attempts at this exact kind of test.
 */
const members: Member[] = [
  member('a', 'Ani', 20, { 'pemrograman frontend': 5, 'desain antarmuka': 3 }),
  member('b', 'Budi', 20, { 'pemrograman backend': 5, 'pengujian': 2 }),
  member('c', 'Citra', 12, { 'desain antarmuka': 5, 'koordinasi': 3 }),
  member('d', 'Dewi', 16, { 'pengujian': 5, 'pemrograman backend': 3 }),
];

const tasks: Task[] = [
  task('t1', 'Bangun UI', 4, ['pemrograman frontend']),
  task('t2', 'Rancang API', 4, ['pemrograman backend']),
  task('t3', 'Tulis tes', 2, ['pengujian']),
  task('t4', 'Desain halaman', 2, ['desain antarmuka']),
];

/** Mirrors the result page: cards are built from the engine's own verdict. */
function cardsFrom(result: ReturnType<typeof globalAssign>, list: Task[]): TaskCardData[] {
  return list.map((t) => {
    const assignment = result.assignments.find((a) => a.taskId === t.id)!;
    const ownerId = assignment.primaryMemberId;
    return {
      task: t,
      ownerName: ownerId ? members.find((m) => m.id === ownerId)?.name ?? null : null,
      ownerScore: ownerId ? (assignment.scores[ownerId]?.breakdown.total ?? null) : null,
      ownerIsEligible: ownerId ? (assignment.scores[ownerId]?.isEligible ?? null) : null,
      ownerReason: null,
      alternativeName: null,
      alternativeScore: null,
      warnings: result.warnings.filter((w) => w.taskId === t.id),
    };
  });
}

describe('T-MATRIX-VISUAL-01 chart data consistency', () => {
  const result = globalAssign(tasks, members, [], { weights: { ...DEFAULT_WEIGHTS }, cosineMap: cos(tasks, members) });
  const summary = summarise(result, members, tasks);
  const cards = cardsFrom(result, tasks);

  it('load chart reads memberLoads exactly, with no second formula', () => {
    const chartData = members.map((m) => ({
      load: result.memberLoads[m.id] ?? 0,
      capacity: m.capacity,
    }));
    expect(chartData).toHaveLength(members.length);
    for (const [i, m] of members.entries()) {
      expect(chartData[i].load).toBe(result.memberLoads[m.id] ?? 0);
      expect(chartData[i].capacity).toBe(m.capacity);
    }
    // Total plotted load equals the sum the summary reports: one number, one source.
    const total = chartData.reduce((s, d) => s + d.load, 0);
    expect(total).toBeCloseTo(summary.totalLoad, 10);
  });

  it('R2 cap shown by the chart equals ideal x the shared multiplier', () => {
    expect(summary.capHours).toBeCloseTo(result.idealLoad * WORKLOAD_CAP_MULTIPLIER, 10);
  });

  it('ring counts only final assignments, never an R3 fallback suggestion', () => {
    const breakdown = allocationBreakdown(cards);
    // Every task is accounted for exactly once.
    expect(breakdown.settled + breakdown.needsAdjustment + breakdown.unassigned).toBe(cards.length);
    expect(breakdown.total).toBe(tasks.length);

    // The critical invariant: only owners who passed the ability floor are final.
    const manuallySettled = cards.filter(
      (c) => c.ownerName !== null && c.ownerIsEligible !== false,
    ).length;
    expect(breakdown.settled).toBe(manuallySettled);
  });

  it('ring stays below the engine assigned count for an assigned-but-ineligible owner', () => {
    /*
     * T-1.01: the R3 best-effort owner is gone (a member under skill level 3 is
     * never recommended), so the only reachable state where the engine names an
     * owner who fails the ability floor is R5 — a locked task keeps its owner
     * even when that owner does not satisfy R3.
     *
     * That state is what matters here: `summarise()` reports the task as
     * assigned because an owner exists, and the ring must NOT echo that as
     * "final". The card status function, not the owner count, decides.
     */
    const fallbackMembers: Member[] = [
      member('a', 'Ani', 40, { koordinasi: 2 }),
      member('b', 'Budi', 40, { koordinasi: 1, 'pemrograman backend': 5 }),
      member('c', 'Citra', 40, { koordinasi: 2, 'desain antarmuka': 4 }),
      member('d', 'Dewi', 40, { pengujian: 4 }),
      member('e', 'Eka', 40, { 'pemrograman frontend': 4 }),
      member('f', 'Fajar', 40, { presentasi: 4 }),
    ];
    const fallbackTasks: Task[] = [
      task('tx', 'Butuh koordinasi', 1, ['koordinasi']),
      task('f1', 'Filler 1', 2, ['pemrograman backend']),
      task('f2', 'Filler 2', 2, ['pengujian']),
    ];
    // Ani (level 2 in koordinasi) is locked onto the task: R5 keeps her as the
    // owner, and she is not an R3 candidate, so her verdict stays ineligible.
    const locked = [{ taskId: 'tx', primaryMemberId: 'a', isLocked: true, scores: {} }];
    const r = globalAssign(fallbackTasks, fallbackMembers, locked, {
      weights: { ...DEFAULT_WEIGHTS },
      cosineMap: cos(fallbackTasks, fallbackMembers),
    });

    const tx = r.assignments.find((a) => a.taskId === 'tx')!;
    const assignedCount = r.assignments.filter((a) => a.primaryMemberId !== '').length;

    // Precondition: an owner exists AND fails the rules — otherwise vacuous.
    expect(tx.primaryMemberId).toBe('a');
    expect(tx.isLocked).toBe(true);
    expect(tx.scores.a?.isEligible).toBe(false);

    const c = fallbackTasks.map((t) => {
      const assignment = r.assignments.find((x) => x.taskId === t.id)!;
      const ownerId = assignment.primaryMemberId;
      return {
        task: t,
        ownerName: ownerId ? fallbackMembers.find((m) => m.id === ownerId)?.name ?? null : null,
        ownerIsEligible: ownerId ? (assignment.scores[ownerId]?.isEligible ?? null) : null,
        warnings: r.warnings.filter((w) => w.taskId === t.id),
      } as TaskCardData;
    });
    const bd = allocationBreakdown(c);

    /*
     * The engine named an owner, so `summarise()` would report the task as
     * assigned. The ring must NOT repeat that as "final": the owner failed the
     * ability floor, so the task belongs under "perlu penyesuaian". This is the
     * single most important assertion in this file.
     */
    expect(assignedCount).toBeGreaterThan(bd.settled);
    expect(bd.settled).toBe(
      c.filter((card) => card.ownerName !== null && card.ownerIsEligible !== false).length,
    );
    expect(bd.needsAdjustment).toBeGreaterThanOrEqual(1);
    // Every task is still accounted for exactly once.
    expect(bd.settled + bd.needsAdjustment + bd.unassigned).toBe(c.length);
  });

  it('empty project yields an empty ring rather than a full one', () => {
    expect(allocationBreakdown([])).toEqual({
      settled: 0,
      needsAdjustment: 0,
      unassigned: 0,
      total: 0,
    });
  });

  it('charts follow a weight change without any second computation', () => {
    const shifted = globalAssign(tasks, members, [], {
      weights: { ...DEFAULT_WEIGHTS, K: 0.1, S: 0.6 },
      cosineMap: cos(tasks, members),
    });
    const shiftedSummary = summarise(shifted, members, tasks);
    // Load follows the engine's new result; the sum rule still holds.
    const total = members.reduce((s, m) => s + (shifted.memberLoads[m.id] ?? 0), 0);
    expect(total).toBeCloseTo(shiftedSummary.totalLoad, 10);
    // Ideal load derives from the tasks, not the weights, so it must not drift.
    expect(shiftedSummary.idealLoad).toBeCloseTo(summary.idealLoad, 10);
  });

  it('fallback mode still produces plottable, real load data', () => {
    const fb = globalAssign(tasks, members, [], { isFallback: true, cosineMap: cos(tasks, members) });
    const fbSummary = summarise(fb, members, tasks);
    expect(Number.isFinite(fbSummary.totalLoad)).toBe(true);
    expect(Number.isFinite(fbSummary.capHours)).toBe(true);
    const bd = allocationBreakdown(cardsFrom(fb, tasks));
    expect(bd.settled + bd.needsAdjustment + bd.unassigned).toBe(tasks.length);
  });
});
