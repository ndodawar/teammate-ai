'use client';

import { useId } from 'react';
import { motion } from 'framer-motion';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION, EASE, STAGGER } from '@/lib/motion/tokens';

/**
 * Rank bars — a horizontal ranking where one row leads.
 *
 * Adapted from "Rank Bars" by Evgeny Shilov (21st.dev, MIT): label, a bar drawn
 * from zero, the value, and a single accent-highlighted hero row. The pattern
 * answers one question well — "who leads this ranking, and by how much?" — which
 * is exactly the question a reader brings to a score comparison, so it is used
 * for both rankings on the recommendation matrix (per-task candidate scores and
 * per-member load).
 *
 * WHAT WAS ADAPTED, NOT COPIED
 *  - No reference code was installed. `package.json` is untouched. The component
 *    is rebuilt from this project's own tokens (`--k/--s/--c/--m`, `--accent`,
 *    `--ok/--warn/--danger`, `stat-figure`, glass tiers) so it cannot drift away
 *    from the rest of the product.
 *  - The reference's hero row is accent-highlighted purely by rank. This product
 *    cannot do that: a candidate with the highest *score* may be excluded by an
 *    assignment rule (brief §7, R1–R5), and highlighting it as the leader would
 *    state something false. So the hero is the first **eligible** row, and
 *    `highlightWhen` is a required prop — a caller has to say what "leads" means
 *    rather than inheriting a default that could be wrong.
 *  - Bars here can be *segmented* (the score bar is K/S/C/M stacked), which the
 *    reference does not do. The reference's single-colour bar is still used via
 *    the same component when only one segment is passed.
 *
 * ACCESSIBILITY
 *  - This is a real `<table>`, not a div stack. The ranking is tabular data:
 *    every row has a name, a value and a role, and a screen reader needs to be
 *    able to relate the value to the name.
 *  - Every bar carries an `aria-label` that spells the value out in words; the
 *    printed numbers are always real values, never the scaled bar lengths.
 *  - Leading is communicated by *text* ("Tertinggi") as well as by the accent
 *    fill, so it survives greyscale, low vision and `forced-colors`.
 *  - `prefers-reduced-motion` draws bars at final width; nothing animates.
 */

export interface RankSegment {
  /** Short code shown in the legend and used as the React key. */
  key: string;
  /** Accessible name, e.g. "Kesesuaian skill". */
  label: string;
  /** 0..1 proportion of the row's own value. */
  value: number;
  /** CSS colour, always a theme token so both themes are contrast-checked. */
  color: string;
}

export interface RankRow {
  id: string;
  /** The row's own name — a member name. Printed as the row heading. */
  name: string;
  /** Secondary line under the label, e.g. an exclusion reason. */
  sublabel?: string;
  /** Real value, used for the printed figure and the sort order. */
  value: number;
  /** Segments that make up the bar. Empty means a single solid bar. */
  segments?: RankSegment[];
  /** Colour for a single-segment bar; ignored when `segments` is set. */
  color?: string;
  /** Role text printed beside the row ("Penanggung jawab", "Tidak layak"). */
  role?: string;
  /** Tint for the role text, e.g. `var(--danger)`. */
  roleColor?: string;
  /**
   * Whether this row is the ranking's leader. The caller decides, because only
   * the caller knows the rule: a score leader and an *eligible* score leader are
   * different rows when R1–R5 bite.
   */
  isLeader: boolean;
}

/**
 * Scale maxima. A leader bar must never look like a full bar if its score is
 * 0.64, so the scale is the largest real value and the printed number is always
 * the true one. Floored to avoid dividing by zero on an empty project.
 */
function barFraction(value: number, max: number): number {
  return Math.max(0.02, Math.min(1, value / Math.max(max, 0.0001)));
}

export function RankBars({
  rows,
  caption,
  valueLabel,
  /** How to print a value, e.g. `(v) => `${Math.round(v * 100)}%``. */
  formatValue,
  /** Legend entries for the segments, when segmented. */
  legend,
  /** Text on the leader row. Defaults to "Tertinggi". */
  leaderLabel = 'Tertinggi',
  /** Optional line under the table, e.g. the formula or a caveat. */
  footnote,
}: {
  rows: RankRow[];
  caption: string;
  valueLabel: string;
  formatValue: (value: number) => string;
  legend?: { key: string; label: string; color: string; weight?: number }[];
  leaderLabel?: string;
  footnote?: React.ReactNode;
}) {
  const reduced = usePrefersReducedMotion();
  const captionId = useId();

  const max = Math.max(...rows.map((r) => r.value), 0.0001);
  const leader = rows.find((r) => r.isLeader);
  // The gap between first and second is what "by how much" actually asks.
  const ranked = [...rows].sort((a, b) => b.value - a.value);
  const runnerUp = ranked.find((r) => r.id !== leader?.id);
  const leadGap = leader && runnerUp ? leader.value - runnerUp.value : null;

  return (
    <div className="space-y-2.5">
      <table className="w-full border-collapse text-left" aria-describedby={captionId}>
        <caption id={captionId} className="sr-only">
          {caption}
        </caption>
        <thead>
          <tr className="border-b border-line">
            <th
              scope="col"
              className="pb-1.5 pr-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted"
            >
              Anggota
            </th>
            <th
              scope="col"
              className="pb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted"
            >
              {valueLabel}
            </th>
            <th
              scope="col"
              className="w-[58px] pb-1.5 pl-2 text-right text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted"
            >
              Nilai
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const fraction = barFraction(row.value, max);
            const segments: RankSegment[] =
              row.segments && row.segments.length > 0
                ? row.segments
                : [{ key: 'v', label: row.name, value: 1, color: row.color ?? 'var(--muted)' }];

            /*
             * The value is spoken in full on every row. Without this a screen
             * reader announced a name and then silence, because the bar itself is
             * decoration to it.
             */
            const spoken = `${row.name}: ${formatValue(row.value)}${
              row.role ? `, ${row.role}` : ''
            }${row.isLeader ? `, ${leaderLabel.toLowerCase()}` : ''}. ${segments
              .map((s) => `${s.label} ${Math.round(s.value * 100)} persen`)
              .join(', ')}. Skor total ${formatValue(row.value).replace('%', ' persen')}.`;

            return (
              <tr
                key={row.id}
                data-testid={`rank-row-${row.id}`}
                data-leader={row.isLeader ? 'true' : 'false'}
                className="border-b border-line/60 align-middle last:border-b-0"
              >
                <th scope="row" className="w-[132px] py-2 pr-2 text-left align-top font-normal">
                  <span className="flex items-center gap-1.5">
                    <span
                      className={`block text-[13px] leading-snug ${
                        row.isLeader ? 'font-semibold text-ink' : 'font-medium text-ink'
                      }`}
                    >
                      {row.name}
                    </span>
                    {row.isLeader && (
                      /* Text, not only the accent fill: leadership has to survive
                         greyscale and forced-colors, and a colour-only cue would
                         be invisible to a reader who prints this page. */
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-tint)] px-1.5 py-[1px] text-[9.5px] font-semibold uppercase tracking-[0.04em] text-accent">
                        <span aria-hidden="true" className="font-mono leading-none">
                          ▲
                        </span>
                        {leaderLabel}
                      </span>
                    )}
                  </span>
                  {row.sublabel && (
                    <span className="mt-0.5 block text-[10.5px] leading-snug text-muted">
                      {row.sublabel}
                    </span>
                  )}
                  {row.role && (
                    <span
                      className="mt-0.5 block text-[10.5px] font-medium leading-snug"
                      style={{ color: row.roleColor ?? 'var(--muted)' }}
                    >
                      {row.role}
                    </span>
                  )}
                </th>

                <td className="py-2 align-top">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      {/*
                        Every bar starts from the same zero line on the left, which
                        is the whole point of a ranking bar: two bars are compared
                        by their right edge, not by their length relative to each
                        other. `overflow-hidden` + rounding keeps the stacked
                        segments inside the track's own shape.
                      */}
                      <div
                        className="flex h-[12px] w-full overflow-hidden rounded-sm bg-line"
                        role="img"
                        aria-label={spoken}
                      >
                        {reduced ? (
                          <div
                            className="flex h-full origin-left"
                            style={{ width: `${fraction * 100}%` }}
                          >
                            {segments.map((segment) => (
                              <span
                                key={segment.key}
                                className="block h-full"
                                style={{
                                  width: `${Math.max(0, Math.min(1, segment.value)) * 100}%`,
                                  backgroundColor: segment.color,
                                }}
                              />
                            ))}
                          </div>
                        ) : (
                          <motion.div
                            data-motion-reveal=""
                            className="flex h-full origin-left"
                            style={{ width: `${fraction * 100}%` }}
                            initial={{ scaleX: 0 }}
                            animate={{ scaleX: 1 }}
                            transition={{
                              duration: DURATION.data,
                              ease: EASE.out,
                              // The leader arrives first and alone; the rest
                              // follow in a short cascade so the eye reads rank
                              // order rather than a wall of simultaneous bars.
                              delay: Math.min(
                                index * 0.04,
                                STAGGER.container.visible.transition.staggerChildren * 3,
                              ),
                            }}
                          >
                            {segments.map((segment) => (
                              <span
                                key={segment.key}
                                className="block h-full"
                                style={{
                                  width: `${Math.max(0, Math.min(1, segment.value)) * 100}%`,
                                  backgroundColor: segment.color,
                                }}
                              />
                            ))}
                          </motion.div>
                        )}
                      </div>

                      {/* Segment read-out in text, so the bar is never the only
                          carrier of the split. */}
                      {segments.length > 1 && (
                        <p
                          className="mt-1 flex flex-wrap gap-x-2.5 font-mono text-[10.5px] tabular-nums text-muted"
                          data-numeric
                        >
                          {segments.map((segment) => (
                            <span key={segment.key}>
                              <span style={{ color: segment.color }}>{segment.key}</span>{' '}
                              {Math.round(segment.value * 100)}
                            </span>
                          ))}
                        </p>
                      )}
                    </div>

                    <span
                      className={`w-[52px] shrink-0 text-right font-mono tabular-nums ${
                        row.isLeader
                          ? 'text-[15px] font-bold text-ink'
                          : 'text-[13px] font-semibold text-ink'
                      }`}
                      data-numeric
                    >
                      {formatValue(row.value)}
                    </span>
                  </div>
                </td>

                <td className="py-2 pl-2 text-right align-top">
                  {row.role && (
                    <span
                      className="inline-block text-[10px] font-medium leading-snug"
                      style={{ color: row.roleColor ?? 'var(--muted)' }}
                    >
                      {row.role}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* "By how much" — the reference's second promise, stated as a number
          rather than left for the reader to subtract two bars by eye. */}
      {leader && leadGap !== null && leadGap > 0 && runnerUp && (
        <p className="text-[10.5px] leading-snug text-muted">
          <span className="font-medium text-ink">{leader.name}</span> memimpin
          dengan selisih{' '}
          <span className="font-mono tabular-nums text-ink" data-numeric>
            {formatValue(leadGap)}
          </span>{' '}
          atas {runnerUp.name}.
        </p>
      )}

      {legend && legend.length > 1 && (
        <ul className="flex flex-wrap gap-x-3.5 gap-y-1.5 border-t border-line pt-2">
          {legend.map((item) => (
            <li key={item.key} className="flex items-center gap-1">
              <span
                aria-hidden="true"
                className="block h-[3px] w-3.5 rounded-full"
                style={{ backgroundColor: item.color }}
              />
              <span className="text-[10.5px] text-muted">
                <span className="font-mono font-bold" style={{ color: item.color }}>
                  {item.key}
                </span>{' '}
                {item.label}
                {typeof item.weight === 'number' ? ` · bobot ${Math.round(item.weight * 100)}%` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}

      {footnote && <div className="text-[10.5px] leading-relaxed text-muted">{footnote}</div>}
    </div>
  );
}
