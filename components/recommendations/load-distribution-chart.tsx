'use client';

import { useId } from 'react';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { RankBars, type RankRow } from './rank-bars';
import { loadStanding, type LoadStanding } from './result-dashboard';

/**
 * T-MATRIX-VISUAL-01 TAHAP 2A — load distribution per member.
 *
 * Why this exists separately from `MemberLoadRow`:
 * `MemberLoadRow` (result-dashboard.tsx) answers "is this person over the line"
 * with one bar scaled against `min(capHours, capacity)`. That is the right
 * question for the matrix view, and it is kept untouched.
 *
 * This chart answers a different question — "how does the team's work sit
 * against the ideal, and who is carrying the surplus" — which a single
 * normalised bar cannot answer, because the ideal mark and the R2 ceiling are
 * three distinct reference lines that must be visible at the same time. So the
 * row here draws: the actual load, a tick at the ideal load, and a tick at the
 * R2 cap, all on one shared axis so bars are comparable across members.
 *
 * DATA: every number comes from the engine result. `load` is
 * `result.memberLoads[memberId]`, `idealLoad` is `result.idealLoad`, and
 * `capHours` is `result.idealLoad * WORKLOAD_CAP_MULTIPLIER` — the same values
 * the summary and the cards print. Nothing here recomputes a score and nothing
 * is hardcoded: the axis maximum is derived from the data itself.
 *
 * ACCESSIBILITY: the chart is not the only carrier of the information. Each row
 * prints its numbers in text (load, ideal, cap) and states its standing in
 * words, so a reader who cannot see the bars loses no fact. Exceeding a limit is
 * signalled by the word "Melebihi batas"/"Mendekati batas" and not by colour
 * alone. The whole list carries a caption and a description.
 */

export interface LoadDatum {
  /** Stable id, used for keys only. */
  id: string;
  name: string;
  /** Hours actually assigned by the engine. */
  load: number;
  /** The member's own available hours; a separate limit from the R2 cap. */
  capacity: number;
}

const STANDING_TEXT: Record<LoadStanding, string> = {
  'dalam-batas': 'Dalam batas',
  'mendekati-batas': 'Mendekati batas',
  'melebihi-batas': 'Melebihi batas',
};

const STANDING_COLOR: Record<LoadStanding, string> = {
  'dalam-batas': 'var(--ok)',
  'mendekati-batas': 'var(--warn)',
  'melebihi-batas': 'var(--danger)',
};

function standingOf(load: number, capHours: number, capacity: number): LoadStanding {
  // Delegates to the shipped helper rather than re-deriving the thresholds, so
  // the chart can never disagree with the pill beside it.
  return loadStanding(load, Math.min(capHours, capacity));
}

export function LoadDistributionChart({
  data,
  idealLoad,
  capHours,
}: {
  data: LoadDatum[];
  idealLoad: number;
  capHours: number;
}) {
  const reduced = usePrefersReducedMotion();
  const titleId = useId();
  const descId = useId();

  if (data.length === 0) {
    return (
      <section
        className="surface-card glass-rim rounded-[var(--radius-card)] p-4 sm:p-5"
        data-testid="load-distribution-chart"
      >
        <h2 className="heading text-[14px] text-ink">Distribusi beban anggota</h2>
        <p className="mt-2 text-[12px] text-muted">
          Belum ada anggota untuk ditampilkan.
        </p>
      </section>
    );
  }

  const over = data.filter((d) => standingOf(d.load, capHours, d.capacity) === 'melebihi-batas').length;

  /*
   * T-REDESIGN-02: rendered with the shared rank-bars pattern, ranked by load.
   *
   * WHO LEADS THIS ONE — and why it is different from the score chart: here the
   * leader is the member carrying the MOST hours, which is a fact about the
   * shape of the team's work, not a recommendation. It is never a "winner". To
   * keep that from reading as praise, the leader is only marked when the row is
   * within limits; a member who carries the most load AND exceeds the cap gets
   * the danger colour and no accent badge, because highlighting an overloaded
   * member as the leader would be congratulating the team for a problem. The
   * ranking itself is unchanged information — the same bars, sorted.
   */
  const rankedByLoad = [...data].sort((a, b) => b.load - a.load);
  const heaviestId =
    rankedByLoad[0] && standingOf(rankedByLoad[0].load, capHours, rankedByLoad[0].capacity) !== 'melebihi-batas'
      ? rankedByLoad[0].id
      : null;

  const rankRows: RankRow[] = rankedByLoad.map((datum) => {
    const standing = standingOf(datum.load, capHours, datum.capacity);
    return {
      id: datum.id,
      name: datum.name,
      // The reference lines are printed as text on every row, so the ticks are
      // never the only way to read the comparison.
      sublabel: `${STANDING_TEXT[standing]} · ideal ${idealLoad.toFixed(2)} · batas ${capHours.toFixed(2)} jam`,
      value: datum.load,
      color: STANDING_COLOR[standing],
      role: `${datum.load.toFixed(2)} / ${datum.capacity} jam`,
      roleColor: STANDING_COLOR[standing],
      isLeader: datum.id === heaviestId,
    };
  });

  return (
    <section
      className="surface-card glass-rim min-w-0 rounded-[var(--radius-card)] p-4 sm:p-5"
      data-testid="load-distribution-chart"
      aria-labelledby={titleId}
      aria-describedby={descId}
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line pb-2">
        <h2 id={titleId} className="heading text-[14px] text-ink">
          Distribusi beban anggota
        </h2>
        <span className="font-mono text-[11px] tabular-nums text-muted" data-numeric>
          ideal {idealLoad.toFixed(2)} jam · batas R2 {capHours.toFixed(2)} jam
        </span>
      </header>

      <p id={descId} className="mt-2 text-[11.5px] leading-relaxed text-muted">
        Batang adalah beban terpasang tiap anggota, diurutkan dari yang terberat. Warna mengikuti
        status beban; anggota terberat yang masih dalam batas ditandai sebagai pemimpin beban,
        bukan sebagai pemenang.
      </p>

      {/* Legend: shape + text, so the marks are identifiable without colour. */}
      <ul className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10.5px] text-muted">
        <li className="flex items-center gap-1.5">
          <span aria-hidden="true" className="h-2 w-3.5 rounded-[1px] bg-ok" />
          dalam batas
        </li>
        <li className="flex items-center gap-1.5">
          <span aria-hidden="true" className="h-2 w-3.5 rounded-[1px] bg-warn" />
          mendekati batas
        </li>
        <li className="flex items-center gap-1.5">
          <span aria-hidden="true" className="h-2 w-3.5 rounded-[1px] bg-danger" />
          melebihi batas
        </li>
      </ul>

      <div className="mt-3">
        <RankBars
          rows={rankRows}
          caption={`Beban terpasang tiap anggota, diurutkan dari yang terberat, dibandingkan beban ideal ${idealLoad.toFixed(
            2,
          )} jam dan batas R2 ${capHours.toFixed(2)} jam.`}
          valueLabel="Beban terpasang"
          formatValue={(v) => `${v.toFixed(2)}`}
          leaderLabel="Terberat"
        />
      </div>

      <p className="mt-3 border-t border-line pt-2.5 text-[11px] leading-relaxed text-muted" aria-live="off">
        {over === 0
          ? 'Semua anggota berada dalam batas beban.'
          : `${over} anggota melebihi batas beban atau jam tersedianya.`}
      </p>

      {/*
        TAHAP 7: a text table of the same data, folded away. The per-row numbers
        above already carry every value in text, so this is the compact form for
        anyone who prefers a table to a set of rows — and it is the honest
        fallback if the bars ever fail to paint. It adds no new numbers.
      */}
      <details className="mt-2">
        <summary className="cursor-pointer text-[11px] font-medium text-ink">
          Tabel distribusi beban
        </summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[340px] border-collapse text-left text-[11px]">
            <caption className="sr-only">
              Beban terpasang tiap anggota dibandingkan beban ideal dan batas R2.
            </caption>
            <thead>
              <tr className="border-b border-line text-[10px] uppercase tracking-[0.08em] text-muted">
                <th scope="col" className="py-1.5 pr-2 font-medium">Anggota</th>
                <th scope="col" className="py-1.5 pr-2 text-right font-medium">Beban</th>
                <th scope="col" className="py-1.5 pr-2 text-right font-medium">Ideal</th>
                <th scope="col" className="py-1.5 pr-2 text-right font-medium">Batas R2</th>
                <th scope="col" className="py-1.5 text-right font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {data.map((datum) => {
                const standing = standingOf(datum.load, capHours, datum.capacity);
                return (
                  <tr key={`row-${datum.id}`} className="border-b border-line/60 last:border-0">
                    <th scope="row" className="max-w-[12ch] truncate py-1.5 pr-2 font-normal text-ink">
                      {datum.name}
                    </th>
                    <td className="py-1.5 pr-2 text-right font-mono tabular-nums text-ink" data-numeric>
                      {datum.load.toFixed(2)}
                    </td>
                    <td className="py-1.5 pr-2 text-right font-mono tabular-nums text-muted" data-numeric>
                      {idealLoad.toFixed(2)}
                    </td>
                    <td className="py-1.5 pr-2 text-right font-mono tabular-nums text-muted" data-numeric>
                      {capHours.toFixed(2)}
                    </td>
                    <td
                      className="py-1.5 text-right text-[10px] font-medium"
                      style={{ color: STANDING_COLOR[standing] }}
                    >
                      {STANDING_TEXT[standing]}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
