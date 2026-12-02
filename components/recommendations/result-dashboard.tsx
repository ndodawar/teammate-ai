'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION, EASE } from '@/lib/motion/tokens';
import { WORKLOAD_CAP_MULTIPLIER } from '@/lib/scoring/constants';
import { describeOverCap } from '@/lib/scoring/interaction';
import type { AssignmentResult, Member, Task } from '@/lib/scoring/types';

/**
 * T-UI-FINAL-01: the recommendation dashboard, written for the person reading it.
 *
 * Every figure on this page comes from ONE `AssignmentResult`. The caller passes
 * the same object it hands to the matrix and the chart, so the summary, the task
 * cards and the full matrix cannot drift apart: there is no second calculation
 * and no separate fetch.
 *
 * The split between "score" and "eligibility" is the point of the whole screen.
 * A score is a comparison between members; eligibility is whether the rules let
 * that member take the task. They are printed in separate, labelled places, and
 * a member is only ever called "penanggung jawab" when the engine actually
 * assigned them (`primaryMemberId`).
 *
 * The copy follows one rule: name the outcome first, the rule code second. A
 * student does not know what R2 is, so the card says "Beban kerja melebihi
 * batas" and prints "R2" only in the small margin. Nothing on this page invented
 * a figure; every sentence is assembled from engine output.
 */

/**
 * The five hard constraints in the words a user can act on.
 *
 * `code` stays visible as small secondary text so an examiner can still map the
 * sentence back to PRD R1–R5, and so the existing tests and the export keep
 * talking about the same rules.
 */
export const RULE_PLAIN: Readonly<Record<'R1' | 'R2' | 'R3' | 'R4' | 'R5', string>> = {
  R1: 'Anggota tidak memiliki waktu tersedia.',
  R2: 'Beban kerja melebihi batas.',
  R3: 'Belum ada anggota dengan kemampuan minimum yang dibutuhkan.',
  R4: 'Setiap tugas hanya memiliki satu penanggung jawab.',
  R5: 'Tugas ini dikunci dan tidak akan berubah otomatis.',
};

/** The four score components in the words a user can act on. */
export const COMPONENT_PLAIN: Readonly<Record<'K' | 'S' | 'C' | 'M', string>> = {
  K: 'Kemiripan kebutuhan tugas',
  S: 'Kesesuaian kemampuan',
  C: 'Ketersediaan kapasitas',
  M: 'Minat anggota',
};

/**
 * The three load standings, as one exhaustive value.
 *
 * The threshold is the R2 ceiling the engine enforces (1,25 × beban ideal), not
 * a number chosen for the bar: "mendekati batas" starts at 80% of that ceiling.
 */
export type LoadStanding = 'dalam-batas' | 'mendekati-batas' | 'melebihi-batas';

export function loadStanding(load: number, capHours: number): LoadStanding {
  // A non-positive cap means the engine could not derive a limit; anything held
  // above zero hours is then over it rather than silently "within bounds".
  if (capHours <= 0) return load > 0 ? 'melebihi-batas' : 'dalam-batas';
  if (load > capHours) return 'melebihi-batas';
  if (load >= capHours * 0.8) return 'mendekati-batas';
  return 'dalam-batas';
}

/**
 * A status label that never relies on colour alone.
 *
 * The mark is a different glyph per state (`✓`, `!`, `×`) and the label is
 * always spelled out, so the meaning survives a greyscale printout, a colour
 * blind reader, and a projector with the contrast turned down.
 */
export function StatusPill({
  standing,
  label,
  size = 'sm',
}: {
  standing: LoadStanding;
  label: string;
  size?: 'sm' | 'md';
}) {
  const mark = standing === 'dalam-batas' ? '✓' : standing === 'mendekati-batas' ? '!' : '×';
  const tone =
    standing === 'dalam-batas'
      ? 'bg-ok-surface text-ok'
      : standing === 'mendekati-batas'
        ? 'bg-warn-surface text-warn'
        : 'bg-danger-surface text-danger';
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full font-semibold ${tone} ${
        size === 'md' ? 'px-2.5 py-1 text-[11.5px]' : 'px-2 py-0.5 text-[10.5px]'
      }`}
    >
      <span aria-hidden="true" className="font-mono text-[11px] leading-none">
        {mark}
      </span>
      {label}
    </span>
  );
}

/** One summary figure. Rendered as a definition pair, not a floating card. */
function Stat({
  label,
  value,
  unit,
  detail,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  unit?: string;
  detail?: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'danger';
}) {
  const toneClass =
    tone === 'danger'
      ? 'text-danger'
      : tone === 'warn'
        ? 'text-warn'
        : tone === 'ok'
          ? 'text-ok'
          : 'text-ink';
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-[10.5px] leading-snug text-muted">{label}</dt>
      <dd className={`font-mono text-[17px] font-semibold leading-none tabular-nums ${toneClass}`} data-numeric>
        {value}
        {unit && <span className="ml-0.5 text-[10.5px] font-normal text-muted">{unit}</span>}
      </dd>
      {detail && <p className="text-[10px] leading-snug text-fog">{detail}</p>}
    </div>
  );
}

export interface DashboardSummary {
  totalTasks: number;
  totalMembers: number;
  assigned: number;
  needsAttention: number;
  totalLoad: number;
  totalCapacity: number;
  capHours: number;
  idealLoad: number;
}

/**
 * Derives the summary from the engine result. Exported so the test can assert
 * the counts against a real `globalAssign` run rather than a hand-written
 * fixture.
 */
export function summarise(
  result: AssignmentResult,
  members: Member[],
  tasks: Task[]
): DashboardSummary {
  const assigned = result.assignments.filter((a) => a.primaryMemberId !== '').length;
  const totalLoad = Object.values(result.memberLoads).reduce((sum, load) => sum + load, 0);
  const totalCapacity = members.reduce((sum, m) => sum + m.capacity, 0);
  return {
    totalTasks: tasks.length,
    totalMembers: members.length,
    assigned,
    // "Needs attention" is a count of tasks the engine could not place, not an
    // estimate: it is the remainder of the same subtraction.
    needsAttention: tasks.length - assigned,
    totalLoad,
    totalCapacity,
    capHours: result.idealLoad * WORKLOAD_CAP_MULTIPLIER,
    idealLoad: result.idealLoad,
  };
}

export function ResultSummary({ summary }: { summary: DashboardSummary }) {
  const reduced = usePrefersReducedMotion();
  const { assigned, needsAttention, totalTasks } = summary;
  /*
   * A percentage only exists when there is something to divide by. Printing
   * "0%" for an empty project would claim a measurement that was never taken, so
   * the figure is omitted rather than defaulted.
   */
  const completion = totalTasks > 0 ? Math.round((assigned / totalTasks) * 100) : null;

  return (
    <section
      className="glass-solid rounded-[var(--radius-card)] p-4 sm:p-5"
      aria-label="Ringkasan hasil pembagian"
      data-testid="result-summary"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line pb-2.5">
        <h2 className="heading text-[14px] text-ink">Ringkasan hasil</h2>
        {completion !== null && (
          <p className="text-[12px] text-muted" data-testid="completion-line">
            <span className="font-mono text-[15px] font-semibold tabular-nums text-ink" data-numeric>
              {completion}%
            </span>{' '}
            tugas sudah punya penanggung jawab
          </p>
        )}
      </header>

      {/*
        The allocation bar states the one fact a student needs first: how much
        of the work is settled. It is a ratio of two real counts, so its width is
        information, not decoration. The same numbers are printed beside it, so
        the bar never has to be read for anyone who cannot see it.
      */}
      <div
        className="mt-3 h-[7px] w-full overflow-hidden rounded-full bg-line"
        role="img"
        aria-label={`${assigned} tugas berhasil dialokasikan, ${needsAttention} tugas perlu perhatian, dari ${totalTasks} tugas.`}
      >
        {reduced ? (
          <div
            className="h-full origin-left rounded-full bg-ok"
            style={{ transform: `scaleX(${totalTasks > 0 ? assigned / totalTasks : 0})` }}
          />
        ) : (
          <motion.div
            data-motion-reveal=""
            className="h-full w-full origin-left rounded-full bg-ok"
            initial={{ scaleX: 0 }}
            animate={{ scaleX: totalTasks > 0 ? assigned / totalTasks : 0 }}
            transition={{ duration: DURATION.data, ease: EASE.out }}
          />
        )}
      </div>

      {/*
        The four indicators the ticket asks for, then two supporting load
        figures. They stay in one grid so a projector shows all six without a
        scroll, and the two that carry a verdict keep their tone in the label
        text as well as the number.
      */}
      <dl className="mt-3.5 grid grid-cols-2 gap-x-5 gap-y-4 lg:grid-cols-4">
        <Stat label="Total tugas" value={String(summary.totalTasks)} unit="tugas" />
        <Stat label="Total anggota" value={String(summary.totalMembers)} unit="orang" />
        <Stat
          label="Tugas berhasil dibagikan"
          value={String(assigned)}
          unit="tugas"
          detail={completion !== null ? `${completion}% dari seluruh tugas` : undefined}
          tone={assigned > 0 ? 'ok' : 'neutral'}
        />
        <Stat
          label="Tugas perlu penyesuaian"
          value={String(needsAttention)}
          unit="tugas"
          detail={
            needsAttention === 0
              ? 'semua tugas sudah punya pemilik'
              : 'lihat alasan di tiap kartu tugas'
          }
          tone={needsAttention > 0 ? 'warn' : 'neutral'}
        />
      </dl>

      <dl className="mt-4 grid grid-cols-2 gap-x-5 gap-y-3 border-t border-line pt-3 sm:grid-cols-3">
        <Stat
          label="Total beban terpasang"
          value={summary.totalLoad.toFixed(0)}
          unit="jam"
          detail={`dari ${summary.totalCapacity} jam tersedia`}
        />
        <Stat
          label="Beban ideal per anggota"
          value={summary.idealLoad.toFixed(2)}
          unit="jam"
          detail="total jam tugas ÷ jumlah anggota"
        />
        <Stat
          label="Batas beban per anggota"
          value={summary.capHours.toFixed(2)}
          unit="jam"
          detail="1,25 × beban ideal"
        />
      </dl>
    </section>
  );
}

/** One component's contribution line inside the disclosure. */
function ContributionRow({
  letter,
  label,
  plain,
  raw,
  weight,
  color,
}: {
  letter: string;
  label: string;
  plain: string;
  raw: number;
  weight: number;
  color: string;
}) {
  const contribution = raw * weight;
  return (
    <div className="space-y-1">
      <dt className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="font-mono text-[10.5px] font-bold" style={{ color }}>
          {letter}
        </span>
        <span className="text-[11.5px] font-medium text-ink">{label}</span>
        <span className="text-[10.5px] text-muted">{plain}</span>
      </dt>
      <dd className="space-y-1">
        <div className="flex items-baseline justify-between gap-2 font-mono text-[11px] tabular-nums" data-numeric>
          <span className="text-ink">{Math.round(raw * 100)}</span>
          <span className="text-muted">
            × {Math.round(weight * 100)}% = {contribution.toFixed(1)} poin
          </span>
        </div>
        <div className="h-[3px] w-full overflow-hidden rounded-full bg-line">
          <div
            className="h-full w-full origin-left rounded-full"
            style={{ transform: `scaleX(${Math.max(0, Math.min(1, raw))})`, backgroundColor: color }}
          />
        </div>
      </dd>
    </div>
  );
}

/**
 * The K/S/C/M disclosure. Collapsed by default so a student meets the verdict
 * first and the arithmetic only when they ask for it, per the ticket's point 4.
 */
export function ScoreDetail({
  breakdown,
  weights,
  isFallback,
  memberName,
  idealLoad,
  capHours,
}: {
  breakdown: { K: number; S: number; C: number; M: number; total: number };
  weights: { K: number; S: number; C: number; M: number };
  isFallback: boolean;
  memberName: string;
  /** Ideal load the engine used, so the disclosure can show the division. */
  idealLoad?: number;
  /** R2 ceiling the engine used (1,25 × ideal), for the same reason. */
  capHours?: number;
}) {
  const [open, setOpen] = useState(false);

  const parts = [
    {
      letter: 'K',
      label: COMPONENT_PLAIN.K,
      plain: 'seberapa dekat kebutuhan tugas dengan profil anggota',
      raw: breakdown.K,
      weight: isFallback ? 0 : weights.K,
      color: 'var(--k)',
    },
    {
      letter: 'S',
      label: COMPONENT_PLAIN.S,
      plain: 'seberapa tinggi kemampuan yang diminta tugas',
      raw: breakdown.S,
      weight: weights.S,
      color: 'var(--s)',
    },
    {
      letter: 'C',
      label: COMPONENT_PLAIN.C,
      plain: 'seberapa lapang jam anggota setelah tugas ini',
      raw: breakdown.C,
      weight: weights.C,
      color: 'var(--c)',
    },
    {
      letter: 'M',
      label: COMPONENT_PLAIN.M,
      plain: 'seberapa tinggi minat anggota pada pekerjaan ini',
      raw: breakdown.M,
      weight: weights.M,
      color: 'var(--m)',
    },
  ];

  const formula = isFallback
    ? `Skor = ${Math.round(weights.S * 100)}% S + ${Math.round(weights.C * 100)}% C + ${Math.round(weights.M * 100)}% M`
    : `Skor = ${Math.round(weights.K * 100)}% K + ${Math.round(weights.S * 100)}% S + ${Math.round(weights.C * 100)}% C + ${Math.round(weights.M * 100)}% M`;

  return (
    <div className="border-t border-line pt-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-[36px] w-full items-center justify-between gap-2 rounded-md px-1 text-left text-[12px] font-medium text-ink transition-colors duration-200 hover:bg-mist focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      >
        <span>Lihat rincian perhitungan</span>
        <span aria-hidden="true" className="font-mono text-[12px] text-muted">
          {open ? '−' : '+'}
        </span>
      </button>

      {open && (
        <div className="space-y-3 pt-2" data-testid="score-detail">
          <p className="text-[11.5px] leading-relaxed text-muted">
            Skor {memberName} dihitung dari empat komponen. Setiap komponen bernilai 0 sampai 100,
            lalu dikalikan bobotnya dan dijumlahkan.
          </p>
          <dl className="grid gap-x-4 gap-y-2.5 sm:grid-cols-2">
            {parts.map((part) => (
              <ContributionRow
                key={part.letter}
                letter={part.letter}
                label={part.label}
                plain={part.plain}
                raw={part.raw}
                weight={part.weight}
                color={part.color}
              />
            ))}
          </dl>
          <p className="font-mono text-[11px] tabular-nums text-ink" data-numeric data-testid="score-formula">
            {formula}
          </p>
          <p className="text-[11px] leading-relaxed text-muted">
            Total = {Math.round(breakdown.total * 100)} poin. Skor ini hanya perbandingan antar
            anggota; kelayakan ditentukan aturan R1 sampai R5.
            {isFallback ? ' Mode cadangan aktif: K tidak dihitung.' : ''}
          </p>

          {/*
            The academic block. It stays inside this disclosure because it answers
            "how exactly", not "what happened", and a presentation should not have
            to scroll past it. Nothing here is new information: the ideal load and
            the cap are the same two figures the engine used.
          */}
          <div className="space-y-2 rounded-[var(--radius-input)] bg-mist px-3 py-2.5">
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-muted">
              Dasar perhitungan
            </p>
            <dl className="space-y-1 text-[11px] leading-relaxed">
              <div>
                <dt className="inline font-medium text-ink">Beban ideal</dt>
                <dd className="inline text-muted">
                  {' '}
                  = total jam seluruh tugas ÷ jumlah anggota
                  {typeof idealLoad === 'number' ? ` = ${idealLoad.toFixed(2)} jam` : ''}
                </dd>
              </div>
              <div>
                <dt className="inline font-medium text-ink">Batas beban</dt>
                <dd className="inline text-muted">
                  {' '}
                  = 1,25 × beban ideal
                  {typeof capHours === 'number' ? ` = ${capHours.toFixed(2)} jam` : ''}
                </dd>
              </div>
            </dl>
            <ul className="space-y-1 border-t border-line pt-2 text-[10.5px] leading-relaxed text-muted">
              {(Object.keys(RULE_PLAIN) as Array<keyof typeof RULE_PLAIN>).map((code) => (
                <li key={code}>
                  <span className="font-mono font-semibold text-ink">{code}</span> — {RULE_PLAIN[code]}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A load bar for one member, with the numbers printed beside it. The bar is
 * scaled against the R2 ceiling so the threshold is visible on the same axis:
 * a bar that reaches the end is a member at the cap, not an arbitrary maximum.
 */
export function MemberLoadRow({
  name,
  load,
  capacity,
  capHours,
  isAfterSimulation,
}: {
  name: string;
  load: number;
  capacity: number;
  capHours: number;
  isAfterSimulation?: boolean;
}) {
  const reduced = usePrefersReducedMotion();
  /*
   * "Melebihi batas" has two distinct causes and they must not be merged: the
   * R2 ceiling counts the whole team, the capacity is this person's own weekly
   * hours. Whichever broke decides the sentence, so the reader is told which
   * number to change.
   */
  const overCap = load > capHours;
  const overCapacity = load > capacity;
  const standing = loadStanding(load, Math.min(capHours, capacity));
  const axis = Math.max(capHours, capacity, load, 0.0001);
  const ratio = Math.max(0, Math.min(1, load / axis));
  const fill =
    standing === 'melebihi-batas'
      ? 'var(--danger)'
      : standing === 'mendekati-batas'
        ? 'var(--warn)'
        : 'var(--ok)';
  const howMuchOver = Number((load - Math.min(capHours, capacity)).toFixed(2));
  const statusLabel =
    standing === 'melebihi-batas'
      ? 'Melebihi batas'
      : standing === 'mendekati-batas'
        ? 'Mendekati batas'
        : 'Dalam batas';
  const explanation = overCapacity
    ? `melewati jam tersedia ${capacity} jam sebanyak ${howMuchOver} jam`
    : overCap
      ? `melewati batas beban ${capHours.toFixed(2)} jam sebanyak ${howMuchOver} jam`
      : standing === 'mendekati-batas'
        ? `sudah memakai ${Math.round((load / Math.max(capHours, 0.0001)) * 100)}% dari batas beban`
        : `sisa ${Number(Math.max(0, Math.min(capHours, capacity) - load).toFixed(2))} jam sebelum batas`;

  return (
    <div className="space-y-1.5" data-testid={`load-row-${name}`} data-standing={standing}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="truncate text-[12.5px] font-medium text-ink">
          {name}
          {isAfterSimulation && <span className="ml-1 text-[10px] font-normal text-muted">(simulasi)</span>}
        </span>
        {/*
          T-ROOT-CAUSE-03 point 5: "0 / 40 jam" read as if 40 were an actual load.
          40 is the member's available capacity, so both numbers are labelled:
          the left one is assigned load, the right one is availability.
        */}
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted" data-numeric>
          beban {load.toFixed(1)} jam
          <span className="text-fog"> · tersedia {capacity} jam</span>
        </span>
      </div>
      <div className="h-[6px] w-full overflow-hidden rounded-full bg-line">
        {reduced ? (
          <div
            className="h-full origin-left rounded-full"
            style={{ transform: `scaleX(${ratio})`, backgroundColor: fill }}
          />
        ) : (
          <motion.div
            data-motion-reveal=""
            className="h-full w-full origin-left rounded-full"
            style={{ backgroundColor: fill }}
            initial={{ scaleX: 0 }}
            animate={{ scaleX: ratio }}
            transition={{ duration: DURATION.data, ease: EASE.out }}
          />
        )}
      </div>
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <StatusPill standing={standing} label={statusLabel} />
        <span className="text-[10.5px] leading-snug text-muted">{explanation}</span>
      </p>
    </div>
  );
}

/**
 * One task's recommendation card. The owner is only named when the engine set
 * `primaryMemberId`; otherwise the card says the task is not allocated and shows
 * the R2 arithmetic from the engine's own `detail`.
 */
export interface TaskCardData {
  task: Task;
  ownerName: string | null;
  ownerScore: number | null;
  /**
   * The engine's verdict for `ownerName` (`CandidateScore.isEligible`).
   *
   * `null` when there is no owner. It is what lets the card label an owner who
   * is NOT eligible: since T-1.01 the only way that still happens is R5 — a task
   * the user locked keeps its owner even if that owner fails R2/R3, and the label
   * says so right next to the name instead of only in a note further down.
   */
  ownerIsEligible?: boolean | null;
  alternativeName: string | null;
  alternativeScore: number | null;
  /** Engine warnings for this task, verbatim. */
  warnings: AssignmentResult['warnings'];
  /**
   * One sentence in user language, already assembled from this member's real
   * breakdown by the caller. Absent when there is no owner to describe; the card
   * then explains the missing assignment instead of inventing a recommendation.
   */
  ownerReason?: string | null;
}

/**
 * The plain-language sentence for a valid assignment.
 *
 * Built from the same `matchingSkills` the engine's own explanation uses, so the
 * sentence names exactly the skills that cleared the R3 floor — never a skill the
 * member merely listed. When nothing cleared the floor the sentence says that
 * instead of praising an ability that was not there.
 */
export function assignmentReason(input: {
  memberName: string;
  matchedSkills: string[];
  requiredSkills: string[];
  score: number;
}): string {
  const skills = input.matchedSkills.join(' dan ');
  if (input.matchedSkills.length > 0) {
    return `Direkomendasikan kepada ${input.memberName} karena kemampuan ${skills} paling sesuai dengan kebutuhan tugas ini, dan kapasitasnya masih mencukupi. Skor kecocokan ${Math.round(
      input.score * 100
    )}%.`;
  }
  if (input.requiredSkills.length === 0) {
    return `Direkomendasikan kepada ${input.memberName} karena tugas ini tidak mensyaratkan kemampuan khusus, dan kapasitasnya masih mencukupi. Skor kecocokan ${Math.round(
      input.score * 100
    )}%.`;
  }
  return `Direkomendasikan kepada ${input.memberName} sebagai kandidat terbaik untuk tugas ini. Skor kecocokan ${Math.round(
    input.score * 100
  )}%.`;
}

/** The three outcomes a task card can show, as one explicit value. */
export type TaskCardStatus = 'dibagikan' | 'perlu-penyesuaian' | 'belum-dibagikan';

export function taskCardStatus(data: TaskCardData): TaskCardStatus {
  if (data.ownerName === null) return 'belum-dibagikan';
  if (data.ownerIsEligible === false) return 'perlu-penyesuaian';
  return 'dibagikan';
}

const CARD_STATUS_COPY: Record<TaskCardStatus, { label: string; standing: LoadStanding }> = {
  dibagikan: { label: 'Sesuai aturan', standing: 'dalam-batas' },
  'perlu-penyesuaian': { label: 'Perlu perhatian', standing: 'mendekati-batas' },
  'belum-dibagikan': { label: 'Tidak dapat ditugaskan', standing: 'melebihi-batas' },
};

export function TaskRecommendationCard({
  data,
  capHours,
  idealLoad,
  onAccept,
  onLock,
  onMove,
  onSplit,
  children,
}: {
  data: TaskCardData;
  capHours: number;
  idealLoad: number;
  onAccept?: () => void;
  onLock?: () => void;
  onMove?: () => void;
  onSplit?: () => void;
  /** The score disclosure and anything else the caller attaches. */
  children?: React.ReactNode;
}) {
  // `ownerIsEligible` is read through `taskCardStatus`, which is the single
  // place the three-way verdict is decided; destructuring it again here would
  // create a second branch that could disagree with the status pill.
  const { task, ownerName, ownerScore, alternativeName, alternativeScore, warnings } = data;
  const status = taskCardStatus(data);
  const statusCopy = CARD_STATUS_COPY[status];
  const isAllocated = status !== 'belum-dibagikan';
  /*
   * T-FINAL-QA-01: an owner with `isEligible: false` must not be printed as if
   * the rules were satisfied. Since T-1.01 that can only be a locked (R5) task,
   * and the verdict travels with the name.
   */
  const impossible = warnings.find((w) => w.code === 'r2_no_candidate' && w.detail?.exceedsCapAlone);
  const r3Warning = warnings.find((w) => w.code === 'r3_no_candidate');
  /*
   * The "Tindakan lainnya" menu is a controlled `<details>` so that picking an
   * action closes it. Left uncontrolled, the panel stayed open over the detail
   * area after a click, hiding the numbers the user had just acted on.
   */
  const [menuOpen, setMenuOpen] = useState(false);
  /*
   * T-3.03: the menu panel is portalled and positioned `fixed` from the
   * trigger's measured rect (see the comment at the trigger for why an in-card
   * absolute panel cannot work).
   */
  const menuDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0 });

  /**
   * Measure the trigger and place the panel below it, flipping up and clamping
   * left when the viewport would clip it. Runs only in the browser and only
   * while open — never during render, so SSR and hydration see no coordinates.
   */
  const placeMenu = useCallback(() => {
    const trigger = menuTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const panelHeight = menuPanelRef.current?.offsetHeight ?? 0;
    const panelWidth = menuPanelRef.current?.offsetWidth ?? 176;
    const gap = 4;
    const margin = 8;

    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = panelHeight > 0 && spaceBelow < panelHeight + gap && rect.top > panelHeight + gap;
    const top = openUp ? rect.top - panelHeight - gap : rect.bottom + gap;

    const maxLeft = window.innerWidth - panelWidth - margin;
    const left = Math.min(Math.max(rect.left, margin), Math.max(maxLeft, margin));

    setMenuPos({ top: Math.round(top), left: Math.round(left) });
  }, []);

  /*
   * Place the panel twice per open, both after the DOM exists:
   *
   *  1. a layout effect, so the first paint is already in position (no jump),
   *  2. a passive effect, because a layout effect on the SERVER logs a warning
   *     and, more importantly, because the menu is frequently opened in the same
   *     tick as a scroll — the second pass runs once the browser has settled the
   *     scroll position and corrects any stale coordinate.
   *
   * A wrong-but-invisible frame is acceptable; a panel parked at an old scroll
   * offset is not.
   */
  useLayoutEffect(() => {
    if (!menuOpen) return;
    placeMenu();
  }, [menuOpen, placeMenu]);

  useEffect(() => {
    if (!menuOpen) return;
    placeMenu();
    // One more frame: `scrollIntoView` is smooth in some browsers and a
    // single measurement can land mid-scroll.
    const id = window.requestAnimationFrame(() => placeMenu());
    return () => window.cancelAnimationFrame(id);
  }, [menuOpen, placeMenu]);

  useEffect(() => {
    if (!menuOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuPanelRef.current?.contains(target)) return;
      if (menuDetailsRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      // The trigger is the control that opened the menu, so focus returns there.
      menuTriggerRef.current?.focus();
    };
    // Capture phase: the page has its own keyboard shortcuts and a focused menu
    // item must never swallow Escape.
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    // `fixed` does not follow the page, so a scroll or a resize re-measures
    // rather than leaving the panel behind where the trigger used to be.
    //
    // The handler measures from the EVENT, not from a state update: the menu is
    // often opened in the same tick as a `scrollIntoView`, and by the time React
    // had committed a new position the user had already scrolled. Reading the
    // rect here costs one layout and is always current.
    window.addEventListener('scroll', placeMenu, true);
    window.addEventListener('resize', placeMenu);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', placeMenu, true);
      window.removeEventListener('resize', placeMenu);
    };
  }, [menuOpen, placeMenu]);

  const overCap = impossible?.detail
    ? describeOverCap({
        taskHours: impossible.detail.taskHours,
        idealLoad: impossible.detail.idealLoad,
        capHours: impossible.detail.capHours,
      })
    : null;

  /*
   * T-3.02: the detail panel prints "Direkomendasikan kepada" above the name and
   * the score figure above this sentence, so the caller's sentence drops that
   * label and that trailing figure. What remains is the reasoning itself, still
   * the caller's own words: no rule code, no "saran terbaik" jargon.
   *
   * The substitute form the caller writes for an R3 fallback (no such prefix)
   * still names the owner and the minimum it missed, so only its closing score
   * is removed here.
   */
  const reasonBody = data.ownerReason
    ? data.ownerReason
        .replace(/^Direkomendasikan kepada [^,]+? karena /, 'Ini karena ')
        .replace(/^Direkomendasikan kepada [^.]+\. /, '')
        .replace(/^Saran terbaik saat ini adalah /, '')
        .replace(/\s*Skor kecocokan \d+%\.$/, '')
        .trim() || null
    : null;

  /*
   * Accepting a recommendation needs an owner to accept. With no owner the engine
   * offered nothing, so the button would be a promise the run cannot keep; the
   * handler is still passed and still used on every card that has an owner.
   */
  const canAccept = Boolean(onAccept) && isAllocated;

  return (
    <article
      className={`surface-card rounded-[var(--radius-card)] p-4 sm:p-5 ${
        status === 'belum-dibagikan' ? 'shadow-[inset_0_0_0_1px_var(--danger)]' : ''
      }`}
      data-testid={`task-card-${task.id}`}
      data-allocated={isAllocated ? 'true' : 'false'}
      data-status={status}
    >
      {/* A. IDENTITAS TUGAS */}
      <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5 border-b border-line pb-2.5">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold leading-snug text-ink">{task.title}</h3>
          <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted" data-numeric>
            {task.estimated_hours} jam · Kesulitan {task.difficulty}/5
          </p>
        </div>
        <StatusPill standing={statusCopy.standing} label={statusCopy.label} size="md" />
      </header>

      <div className="pt-3">
        {isAllocated ? (
          /* B. PENANGGUNG JAWAB */
          <div className="min-w-0">
            <p className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted">
              Direkomendasikan kepada
            </p>
            <p className="mt-0.5 text-[17px] font-bold leading-tight text-ink">{ownerName}</p>
          </div>
        ) : (
          /* C. INFORMASI PENTING (Unassigned case) */
          <p className="text-[13.5px] leading-relaxed text-ink" data-testid={`card-unassigned-${task.id}`}>
            {impossible?.detail && overCap
              ? `Tugas (${impossible.detail.taskHours} jam) melebihi batas beban (${impossible.detail.capHours.toFixed(
                  2
                )} jam).`
              : r3Warning
                ? 'Belum ada anggota yang memenuhi kemampuan minimum.'
                : 'Beban anggota lain penuh atau tugas perlu dipecah.'}
          </p>
        )}

        {/* C. INFORMASI PENTING (Allocated with warning) */}
        {r3Warning && isAllocated && (
          <p className="mt-2 text-[11.5px] font-medium text-warn" data-testid={`card-r3-${task.id}`}>
            Belum ada anggota yang memenuhi kemampuan minimum.
          </p>
        )}
      </div>

      {/* D. TINDAKAN */}
      {(onAccept || onLock || onMove || onSplit) && (
        <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-2 border-t border-line pt-3.5">
          {onMove && (
            <button
              type="button"
              onClick={onMove}
              className="inline-flex min-h-[34px] cursor-pointer items-center rounded-full bg-accent-strong px-4 text-[12px] font-semibold text-accent-ink transition-colors duration-200 hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] max-sm:min-h-[44px]"
            >
              Ubah penanggung jawab
            </button>
          )}

          {(canAccept || onLock || onSplit) && (
            /*
             * T-3.03: `<details>` is kept as the trigger because it is the
             * native disclosure that already works without JS, but the PANEL is
             * no longer its child. Two ancestors make an in-card absolute panel
             * impossible to raise:
             *
             *  - `.surface-card` is `position: relative` with a backdrop-filter,
             *    so the card is a stacking context: a `z-index` inside it can
             *    never climb above the NEXT card, which is its sibling.
             *  - `document.body` is `overflow-x: clip`, which is still a scroll
             *    container, so it clips fixed-position descendants too.
             *
             * So the panel is portalled to `document.body` and positioned
             * `fixed` from the trigger's own rect: it escapes both the card's
             * stacking context and the body clip, and being `fixed` it never
             * changes any card's size or position. Coordinates are measured on
             * open and on resize/scroll, never during render.
             */
            <details
              ref={menuDetailsRef}
              className="group"
              open={menuOpen}
              onToggle={(e) => {
                const details = e.currentTarget as HTMLDetailsElement;
                /*
                 * Assign the property back to the ELEMENT. React reapplies its
                 * own `open` value after this handler, so without this line a
                 * menu closed by Escape/outside-click/choice would stay open in
                 * the DOM and the native toggle could never fire again.
                 */
                details.open = details.open;
                setMenuOpen(details.open);
              }}
            >
              <summary
                ref={menuTriggerRef}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                className="inline-flex min-h-[34px] cursor-pointer list-none items-center rounded-full border border-line px-3 text-[12px] font-medium text-ink transition-colors duration-200 hover:bg-mist focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] max-sm:min-h-[44px]"
              >
                Tindakan lainnya
                <span aria-hidden="true" className="ml-1.5 transition-transform duration-200 group-open:rotate-180">↓</span>
              </summary>
              {menuOpen &&
                createPortal(
                  <div
                    ref={menuPanelRef}
                    role="menu"
                    aria-label="Tindakan lainnya"
                    data-testid="task-card-menu"
                    style={{ top: menuPos.top, left: menuPos.left }}
                    className="fixed z-50 flex w-44 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-line bg-card shadow-lg"
                  >
                    {canAccept && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          onAccept?.();
                        }}
                        className="px-3 py-2 text-left text-[12px] hover:bg-mist"
                      >
                        Terima rekomendasi
                      </button>
                    )}
                    {onSplit && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          onSplit();
                        }}
                        className="px-3 py-2 text-left text-[12px] hover:bg-mist"
                      >
                        Pecah tugas
                      </button>
                    )}
                    {onLock && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          onLock();
                        }}
                        className="px-3 py-2 text-left text-[12px] hover:bg-mist"
                      >
                        Kunci tugas
                      </button>
                    )}
                  </div>,
                  document.body,
                )}
            </details>
          )}
        </div>
      )}

      {/* E. DETAIL TAMBAHAN (Collapsible) */}
      <details className="mt-3 group border-t border-line/60 pt-1">
        <summary className="flex min-h-[32px] cursor-pointer list-none items-center justify-between px-1 text-[11.5px] font-medium text-muted hover:text-ink">
          <span>Detail perhitungan dan alternatif</span>
          <span aria-hidden="true" className="font-mono text-[10px] group-open:rotate-180">▼</span>
        </summary>
        <div className="space-y-4 pb-2 pt-3">
          {isAllocated && (
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[11px] font-medium uppercase text-muted">Skor kecocokan</span>
                <span className="font-mono text-[13px] font-bold text-ink">
                  {Math.round((ownerScore ?? 0) * 100)}%
                </span>
              </div>
              {/*
                The caller's sentence already opens with "Direkomendasikan kepada
                <nama>", the same words as the label above it. Stripping that
                prefix here keeps one statement of the recommendation on screen
                instead of two, without editing the engine-facing sentence.
              */}
              {reasonBody && (
                <p className="rounded-md bg-mist p-2 text-[11.5px] leading-relaxed text-ink">
                  {reasonBody}
                </p>
              )}
              {children}
            </div>
          )}

          <div className="space-y-1.5 pt-1">
            <span className="text-[11px] font-medium uppercase text-muted">Alternatif</span>
            {alternativeName ? (
              <p className="flex items-baseline justify-between gap-2 text-[12px] text-ink">
                <span>{alternativeName}</span>
                <span className="font-mono text-muted">{Math.round((alternativeScore ?? 0) * 100)}%</span>
              </p>
            ) : (
              <p className="text-[12px] text-muted">Belum ada alternatif yang memenuhi aturan</p>
            )}
          </div>

          <div className="border-t border-line/40 pt-3 text-[11px] leading-relaxed text-muted">
            <p>
              Batas beban {capHours.toFixed(2)} jam · beban ideal {idealLoad.toFixed(2)} jam · R2
            </p>
          </div>
        </div>
      </details>
    </article>
  );
}
