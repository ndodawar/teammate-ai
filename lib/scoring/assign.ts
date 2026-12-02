import { Member, Task, CandidateScore, TaskAssignment, AssignmentResult, ScoreBreakdown, AssignmentWarning } from './types';
import { computeScore } from './score';
import { checkR1, checkR2, checkR3, hasQualifiedMember, skillLevelFor } from './rules';
import { DEFAULT_WEIGHTS, FALLBACK_WEIGHTS, WORKLOAD_CAP_MULTIPLIER } from './constants';

export type TaskMemberCosineMap = Record<string, Record<string, number>>;

export function generateExplanation(task: Task, member: Member, breakdown: ScoreBreakdown): string {
  // T-ROOT-CAUSE-03: the same normalisation the score uses, so the sentence
  // cannot name a skill the score did not credit.
  const matchedSkills = task.required_skills.filter(s => skillLevelFor(member, s) >= 3);
  const skillText = matchedSkills.length > 0
    ? `memiliki keterampilan relevan (${matchedSkills.join(', ')})`
    : `memenuhi persyaratan dasar`;

  return `${member.name} ${skillText} dengan skor kesesuaian ${Math.round(breakdown.total * 100)}% dan sisa kapasitas yang memadai.`;
}

export interface AssignmentOptions {
  weights?: { K: number; S: number; C: number; M: number };
  isFallback?: boolean;
  cosineMap?: TaskMemberCosineMap;
}

export function globalAssign(
  tasks: Task[],
  members: Member[],
  existingAssignments: TaskAssignment[] = [],
  options: AssignmentOptions = {}
): AssignmentResult {
  const isFallback = options.isFallback ?? false;
  // FR-13 defines the fallback *defaults*; FR-10 lets the user adjust weights.
  // Caller weights are honoured in both modes, and fallback mode keeps K at 0
  // (see computeScore), so a fallback score still spans a 1.00 scale.
  const weights = options.weights ?? (isFallback ? FALLBACK_WEIGHTS : DEFAULT_WEIGHTS);
  const cosineMap = options.cosineMap ?? {};
  const totalEffort = tasks.reduce((sum, t) => sum + t.estimated_hours, 0);
  /*
   * R1 runs before the workload budget is spent: a member with 0 available
   * hours is out of the candidate pool, so they must not also receive a share
   * of the work. Dividing by every member let an excluded member inflate the
   * pool, shrink the ideal load, and tighten the R2 cap for everyone still in
   * it. With 8 hours across 2 members where one has 0 hours, the old divisor
   * produced an ideal load of 4 (cap 5) instead of 8 (cap 10), so the second
   * task was reported as unassignable for a member who had room for it.
   */
  const loadBearingMembers = members.filter(m => checkR1(m));
  const idealLoad = loadBearingMembers.length > 0 ? totalEffort / loadBearingMembers.length : 0;

  const memberLoads: Record<string, number> = {};
  members.forEach(m => { memberLoads[m.id] = 0; });

  const warnings: AssignmentWarning[] = [];

  // Map existing locked or current assignments
  const lockedMap = new Map<string, string>(); // taskId -> memberId
  existingAssignments.forEach(a => {
    if (a.isLocked) {
      lockedMap.set(a.taskId, a.primaryMemberId);
      memberLoads[a.primaryMemberId] = (memberLoads[a.primaryMemberId] || 0) + (tasks.find(t => t.id === a.taskId)?.estimated_hours || 0);
    }
  });

  /*
   * T-6.09 / R2 + R5: a locked task keeps its owner even if that already breaks
   * the cap. R5 says a locked task must not change on recompute, so the
   * assignment stands — but the user is told instead of being shown a silent
   * overload. This check runs once, before any new task can worsen the load.
   */
  for (const [taskId, memberId] of lockedMap) {
    const task = tasks.find(t => t.id === taskId);
    const member = members.find(m => m.id === memberId);
    if (!task || !member) continue;
    if (!checkR2(member, { ...task, estimated_hours: 0 }, memberLoads[memberId] || 0, idealLoad)) {
      warnings.push({
        code: 'r2_locked_overload',
        taskId,
        memberId,
        message:
          `Tugas terkunci "${task.title}" membuat beban ${member.name} menjadi ` +
          `${(memberLoads[memberId] || 0).toFixed(2)} jam, melebihi batas R2 ` +
          `${(idealLoad * WORKLOAD_CAP_MULTIPLIER).toFixed(2)} jam (1,25 × beban ideal ` +
          `${idealLoad.toFixed(2)} jam). Tugas dipertahankan karena terkunci (R5).`,
      });
    }
  }

  // Sort tasks by effort descending (largest first)
  const sortedTasks = [...tasks].sort((a, b) => b.estimated_hours - a.estimated_hours);
  const assignments: TaskAssignment[] = [];

  for (const task of sortedTasks) {
    const isLocked = lockedMap.has(task.id);
    let primaryMemberId = lockedMap.get(task.id) || '';
    const scores: Record<string, CandidateScore> = {};

    /*
     * R3 pool, per PRD 8.2: "jika ada anggota dengan minimal satu skill wajib
     * berlevel 3 atau lebih, hanya anggota tersebut yang menjadi kandidat" —
     * .some(), the literal PRD rule, user-confirmed for T-6.09.
     *
     * T-1.01: when NOBODY qualifies the pool is empty, and there is no
     * best-effort fallback any more — a member who fails R3 is never presented
     * as a candidate and never becomes an owner. The task is left unassigned
     * with the `r3_no_candidate` warning below, which says why.
     */
    const eligiblePool = checkR3(task, members);
    const r3Satisfied = hasQualifiedMember(task, members);

    if (!r3Satisfied && !isLocked) {
      warnings.push({
        code: 'r3_no_candidate',
        taskId: task.id,
        message:
          `Tidak ada anggota dengan skill wajib (${task.required_skills.join(', ')}) ` +
          `pada level minimal 3. Belum ada anggota yang memenuhi kemampuan minimum, ` +
          `sehingga tugas ini tidak memiliki penanggung jawab.`,
      });
    }

    for (const member of members) {
      const currentLoad = memberLoads[member.id] || 0;
      const rawCosine = cosineMap[task.id]?.[member.id];

      // A missing cosine only warrants a throw when the hybrid score depends on it.
      // In fallback mode K is dropped, so every pair is scored from S/C/M alone.
      if (rawCosine === undefined && !isFallback) {
        throw new Error(`Embedding missing for task ${task.id} member ${member.id}`);
      }

      // The score is always the real score (T-6.09: never falsified to 0).
      const breakdown = computeScore(
        task,
        member,
        currentLoad,
        idealLoad,
        rawCosine ?? 0,
        weights,
        isFallback
      );

      // Eligibility is decided by R1 + R2 + R3 only — never by the score value.
      const passesR1 = checkR1(member);
      const passesR2 = checkR2(member, task, currentLoad, idealLoad);
      const inR3Pool = eligiblePool.some(em => em.id === member.id);
      // T-1.01: a member outside the R3 pool is never eligible, in either case.
      const isEligible = passesR1 && passesR2 && inR3Pool;

      const memberWarnings: string[] = [];
      if (!passesR1) {
        memberWarnings.push('R1: jam tersedia 0 — anggota dikeluarkan dari kandidat.');
      }
      if (passesR1 && !passesR2) {
        const nextLoad = currentLoad + task.estimated_hours;
        memberWarnings.push(
          `R2: beban ${nextLoad.toFixed(2)} jam melebihi batas ` +
          `${(idealLoad * WORKLOAD_CAP_MULTIPLIER).toFixed(2)} jam (1,25 × beban ideal).`
        );
      }
      // A member outside the R3 pool is told why they are not a candidate.
      if (!inR3Pool) {
        memberWarnings.push(
          `R3: tidak ada skill wajib pada level minimal 3 (${task.required_skills.join(', ')}).`
        );
      }

      scores[member.id] = {
        memberId: member.id,
        breakdown,
        isEligible,
        warnings: memberWarnings.length > 0 ? memberWarnings : undefined,
        reason: generateExplanation(task, member, breakdown)
      };
    }

    if (!isLocked) {
      // Highest-scoring member who satisfies R1, R2 and R3.
      const sortedCandidates = Object.values(scores)
        .filter(c => c.isEligible)
        .sort((a, b) => b.breakdown.total - a.breakdown.total);

      if (sortedCandidates.length > 0) {
        primaryMemberId = sortedCandidates[0].memberId;
        memberLoads[primaryMemberId] = (memberLoads[primaryMemberId] || 0) + task.estimated_hours;
      } else {
        /*
         * T-6.09 / T-1.01. Two situations end up here and both leave the task
         * UNASSIGNED, with a warning that names the rule that blocked it:
         *
         *  (a) R3 has no qualified member (T-1.01): a member below the minimum
         *      skill is never recommended. Formerly the best member clearing R1
         *      and R2 was suggested here as a "best effort"; that is exactly the
         *      unqualified candidate T-1.01 removes.
         *
         *  (b) R2 has no candidate: everyone who could do the task would exceed
         *      1.25 x ideal load. Decision A: the task stays unassigned. R4 still
         *      holds: zero owners is not more than one.
         */
        primaryMemberId = '';

        const everyR1Blocked = members.every(m => !checkR1(m));
        if (!everyR1Blocked) {
          const capHours = idealLoad * WORKLOAD_CAP_MULTIPLIER;
          // A task heavier than the cap can never be placed, however idle the
          // roster is; saying "no candidate" alone would send the user looking
          // for a free member who does not exist.
          const exceedsCapAlone = task.estimated_hours > capHours;
          /*
           * T-1.01: R3 is reported whenever the R3 pool itself is empty, so the
           * user is told "belum ada anggota yang memenuhi kemampuan minimum"
           * rather than an R2 sentence about a cap that does not apply. The
           * task-level warning was already pushed above in that case, so it is
           * not repeated here.
           */
          if (r3Satisfied) {
            warnings.push({
              code: 'r2_no_candidate',
              taskId: task.id,
              message: exceedsCapAlone
                ? `Tugas "${task.title}" belum memiliki penanggung jawab: estimasi ` +
                  `${task.estimated_hours} jam melebihi batas R2 ${capHours.toFixed(2)} jam ` +
                  `(1,25 × beban ideal ${idealLoad.toFixed(2)} jam), sehingga tidak ada ` +
                  `anggota yang dapat menerimanya.`
                : `Tugas "${task.title}" belum memiliki penanggung jawab: tidak ada ` +
                  `kandidat yang memenuhi batas beban R2 ` +
                  `${capHours.toFixed(2)} jam ` +
                  `(1,25 × beban ideal ${idealLoad.toFixed(2)} jam).`,
              detail: {
                taskHours: task.estimated_hours,
                idealLoad,
                capHours,
                exceedsCapAlone,
              },
            });
          }
        }
      }
    }

    // Alternative: best eligible member other than the primary (R2/R3 enforced).
    const sortedAll = Object.values(scores).sort((a, b) => b.breakdown.total - a.breakdown.total);
    const alternative = sortedAll.find(c => c.memberId !== primaryMemberId && c.isEligible);

    assignments.push({
      taskId: task.id,
      primaryMemberId,
      alternativeMemberId: alternative?.memberId,
      isLocked,
      scores
    });
  }

  return {
    assignments,
    memberLoads,
    idealLoad,
    warnings
  };
}
