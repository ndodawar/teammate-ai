'use client';

import { useId } from 'react';
import { motion } from 'framer-motion';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION, EASE } from '@/lib/motion/tokens';
import { CountUp } from '@/components/motion/count-up';
import { taskCardStatus, type TaskCardData } from './result-dashboard';

/**
 * T-MATRIX-VISUAL-01 TAHAP 2C — allocation status as a progress ring.
 *
 * THE ONE RULE THIS CHART MUST NOT BREAK: a candidate the engine merely
 * nominated is not a final assignment. R3 fallback can hand a task an owner who
 * does not meet the ability floor, and `summarise()` counts that task as
 * `assigned` because `primaryMemberId !== ''`. That count is correct for what it
 * measures ("the engine placed someone"), but it is NOT the number this ring is
 * allowed to celebrate — a ring that reads "all done" while tasks still need
 * adjustment would be the fake recommendation the rules forbid.
 *
 * So the ring does not use `assigned`. It classifies each task through
 * `taskCardStatus()`, the same function the cards use to label themselves, and
 * splits three ways:
 *   dibagikan         — owner exists and passed R3  → settled
 *   perlu-penyesuaian — owner exists but failed R3  → suggested, not settled
 *   belum-dibagikan   — no owner at all             → unsettled
 *
 * Only `dibagikan` fills the ring. The other two are shown as separate segments
 * and named in text, so "settled" can never absorb "needs adjustment".
 *
 * GEOMETRY: an SVG arc via stroke-dasharray. The animation moves
 * stroke-dashoffset only — a transform-like property that does not trigger
 * layout — and the final offset is the exact ratio, so the drawn arc equals the
 * real proportion at rest.
 */

export interface AllocationBreakdown {
  settled: number;
  needsAdjustment: number;
  unassigned: number;
  total: number;
}

/** Classifies every task with the card's own status function. */
export function allocationBreakdown(cards: TaskCardData[]): AllocationBreakdown {
  let settled = 0;
  let needsAdjustment = 0;
  let unassigned = 0;
  for (const card of cards) {
    const status = taskCardStatus(card);
    if (status === 'dibagikan') settled += 1;
    else if (status === 'perlu-penyesuaian') needsAdjustment += 1;
    else unassigned += 1;
  }
  return { settled, needsAdjustment, unassigned, total: cards.length };
}

const SIZE = 96;
const STROKE = 9;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function AllocationRing({
  breakdown,
  className,
}: {
  breakdown: AllocationBreakdown;
  className?: string;
}) {
  const reduced = usePrefersReducedMotion();
  const titleId = useId();
  const descId = useId();
  const { settled, needsAdjustment, unassigned, total } = breakdown;

  /*
   * Three shares of one whole. Computed from counts, not from a percentage
   * someone typed: if `total` is 0 the ring is empty and says so, rather than
   * dividing by zero or showing a full circle that claims completion.
   */
  const settledShare = total > 0 ? settled / total : 0;
  const adjustShare = total > 0 ? needsAdjustment / total : 0;
  const settledPct = total > 0 ? Math.round(settledShare * 100) : null;

  // Arc lengths in stroke units. The settled arc starts at the top (rotate -90).
  const settledLen = settledShare * CIRCUMFERENCE;
  const adjustLen = adjustShare * CIRCUMFERENCE;
  // The "needs adjustment" arc begins where the settled arc ends.
  const adjustOffset = -settledLen;

  const desc =
    total === 0
      ? 'Belum ada tugas.'
      : `${settled} tugas sudah punya penanggung jawab final, ${needsAdjustment} tugas masih butuh penyesuaian, ${unassigned} belum dapat dibagikan, dari ${total} tugas.`;

  return (
    <div className={className}>
      <div className="flex items-center gap-3.5">
        <div className="relative shrink-0" style={{ width: SIZE, height: SIZE }}>
          <svg
            width={SIZE}
            height={SIZE}
            viewBox={`0 0 ${SIZE} ${SIZE}`}
            role="img"
            aria-labelledby={`${titleId} ${descId}`}
            data-testid="allocation-ring"
          >
            <title id={titleId}>Status pembagian tugas</title>
            <desc id={descId}>{desc}</desc>

            {/* Track */}
            <circle
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              fill="none"
              stroke="var(--line)"
              strokeWidth={STROKE}
            />

            {/* Needs-adjustment arc: dashed, so it is distinguishable without colour. */}
            {adjustLen > 0 && (
              <circle
                cx={SIZE / 2}
                cy={SIZE / 2}
                r={RADIUS}
                fill="none"
                stroke="var(--warn)"
                strokeWidth={STROKE}
                strokeDasharray={`${adjustLen} ${CIRCUMFERENCE}`}
                strokeDashoffset={adjustOffset}
                strokeLinecap="butt"
                transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
              />
            )}

            {/* Settled arc: the only segment that counts as final. */}
            <motion.circle
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              fill="none"
              stroke="var(--ok)"
              strokeWidth={STROKE}
              strokeLinecap="round"
              strokeDasharray={CIRCUMFERENCE}
              transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
              initial={reduced ? false : { strokeDashoffset: CIRCUMFERENCE }}
              animate={{ strokeDashoffset: CIRCUMFERENCE - settledLen }}
              transition={{ duration: reduced ? 0 : DURATION.reveal, ease: EASE.out }}
            />
          </svg>

          {/* Centre label: the share, or a dash when there is nothing to divide. */}
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
            {settledPct === null ? (
              <span className="font-mono text-[15px] font-semibold tabular-nums leading-none text-ink" data-numeric>
                —
              </span>
            ) : (
              <CountUp
                value={settledPct}
                suffix="%"
                className="font-mono text-[15px] font-semibold tabular-nums leading-none text-ink"
              />
            )}
            <span className="mt-0.5 text-[8.5px] uppercase tracking-[0.1em] text-muted">
              final
            </span>
          </div>
        </div>

        {/*
          The legend is the accessible reading of the ring: same three numbers,
          in text, each with a distinct marker shape. Screen-reader users get the
          <desc> above; sighted users get this list; nobody depends on the arc.
        */}
        <dl className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-baseline justify-between gap-2">
            <dt className="flex items-center gap-1.5 text-[11.5px] text-ink">
              <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-ok" />
              Sudah dibagikan
            </dt>
            <dd className="font-mono text-[12px] tabular-nums text-ink" data-numeric>
              {settled}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="flex items-center gap-1.5 text-[11.5px] text-ink">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full border border-dashed border-warn bg-warn-surface"
              />
              Perlu penyesuaian
            </dt>
            <dd className="font-mono text-[12px] tabular-nums text-ink" data-numeric>
              {needsAdjustment}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="flex items-center gap-1.5 text-[11.5px] text-ink">
              <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-line-strong" />
              Belum dapat dibagikan
            </dt>
            <dd className="font-mono text-[12px] tabular-nums text-ink" data-numeric>
              {unassigned}
            </dd>
          </div>
        </dl>
      </div>

      {needsAdjustment > 0 && (
        <p className="mt-2.5 text-[10.5px] leading-relaxed text-muted">
          Angka &ldquo;perlu penyesuaian&rdquo; berarti tugas sudah punya saran pemilik, tetapi
          saran itu belum memenuhi aturan kemampuan minimum &mdash; jadi belum dihitung final.
        </p>
      )}
    </div>
  );
}
