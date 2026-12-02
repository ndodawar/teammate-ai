'use client';

import { RankBars, type RankRow } from './rank-bars';

/**
 * Candidate score chart for one task (DESIGN.md §5.2, PRD FR-08/FR-09).
 *
 * Why a stacked bar per candidate rather than a separate chart per component:
 * the reader has one question, "who fits this task best, and why". A stacked bar
 * answers both at once, because the total length is the final score and the
 * segment split shows which component produced it. Four side-by-side charts
 * would answer "what is K for everyone" and leave the reader to add the columns
 * up by hand.
 *
 * The bar is horizontal so member names stay readable without rotation, and the
 * segment order is fixed (K, S, C, M) so two bars are always comparable.
 *
 * T-REDESIGN-02: the layout is now the rank-bars pattern (adapted from 21st.dev,
 * MIT): rows sorted by score, each bar drawn from a shared zero, one leading row
 * highlighted. The leader is the highest-scoring ELIGIBLE row — never simply the
 * highest score — because an R1–R5 exclusion must not be dressed as a winner.
 *
 * Accessibility: the value of every segment is printed next to its bar in
 * `tabular-nums`, every bar carries an `aria-label` spelling out the whole
 * breakdown, and exclusion is signalled by a text label plus a strike marker,
 * not by colour alone. Segments use the --k/--s/--c/--m tokens, which are
 * contrast-verified for both themes in globals.css.
 */

export interface ChartComponent {
  key: 'K' | 'S' | 'C' | 'M';
  label: string;
  color: string;
  /** Weight actually applied, so a fallback run shows K as not counted. */
  weight: number;
}

/**
 * The five states the matrix must distinguish (T-FIX-MATRIX-01 point 10).
 *
 * Derived in one place so the chart, the panel and the matrix cell cannot
 * disagree. The order matters: an R1 exclusion is decided before any score is
 * computed, and an R3 warning applies only to a member who is otherwise
 * eligible, so a member excluded by R2 is never called a "valid alternative".
 */
export type CandidateStatus = 'primary' | 'alternative' | 'candidate' | 'gugur-r1' | 'gugur-r2' | 'gugur-r3' | 'gugur';

export function candidateStatus(row: {
  isPrimary: boolean;
  isAlternative: boolean;
  isEligible: boolean;
  rule?: string;
}): CandidateStatus {
  if (row.isPrimary) return 'primary';
  if (row.isAlternative) return 'alternative';
  if (row.isEligible) return 'candidate';
  if (row.rule === 'R1') return 'gugur-r1';
  if (row.rule === 'R2') return 'gugur-r2';
  if (row.rule === 'R3') return 'gugur-r3';
  return 'gugur';
}

/** Short Indonesian label for a status, used as visible text, never colour. */
export function candidateStatusLabel(status: CandidateStatus): string {
  switch (status) {
    case 'primary':
      return 'utama';
    case 'alternative':
      return 'alternatif';
    case 'candidate':
      return 'kandidat';
    case 'gugur-r1':
      return 'gugur R1';
    case 'gugur-r2':
      return 'gugur R2';
    case 'gugur-r3':
      return 'gugur R3';
    default:
      return 'gugur';
  }
}

/**
 * T-UI-FINAL-01: the eligibility column in the words a user can read.
 *
 * "gugur R2" is a code, not a sentence. This is the same five states the matrix
 * distinguishes, spelled out; the code still travels in `code` so an examiner can
 * map the row back to the PRD without the reader having to decode it first.
 */
export function candidateEligibilityPlain(status: CandidateStatus): {
  label: string;
  code?: string;
  reason: string;
} {
  switch (status) {
    case 'primary':
      return { label: 'Penanggung jawab', reason: 'Memenuhi semua aturan dan skor tertinggi.' };
    case 'alternative':
      return { label: 'Alternatif', reason: 'Layak menerima tugas ini sebagai pilihan kedua.' };
    case 'candidate':
      return { label: 'Layak', reason: 'Memenuhi aturan, tetapi skornya belum tertinggi.' };
    case 'gugur-r1':
      return {
        label: 'Tidak layak',
        code: 'R1',
        reason: 'Anggota tidak memiliki waktu tersedia.',
      };
    case 'gugur-r2':
      return { label: 'Tidak layak', code: 'R2', reason: 'Beban kerja melebihi batas.' };
    case 'gugur-r3':
      return {
        label: 'Tidak layak',
        code: 'R3',
        reason: 'Belum ada kemampuan minimum yang dibutuhkan.',
      };
    default:
      return { label: 'Tidak layak', reason: 'Tidak memenuhi aturan penugasan.' };
  }
}

export interface ChartRow {
  memberId: string;
  name: string;
  /** Component values on the 0..1 scale the engine produced. */
  K: number;
  S: number;
  C: number;
  M: number;
  total: number;
  isPrimary: boolean;
  isAlternative: boolean;
  isEligible: boolean;
  /** Rule that excluded the member, already derived from engine warnings. */
  rule?: string;
}

export function CandidateScoreChart({
  rows,
  components,
  isFallback,
  idealLoad,
  capHours,
}: {
  rows: ChartRow[];
  components: ChartComponent[];
  isFallback: boolean;
  /** Shown in the caption when a task cannot be placed. */
  idealLoad?: number;
  capHours?: number;
}) {
  if (rows.length === 0) {
    return (
      <p className="text-[11px] leading-relaxed text-muted">
        Tidak ada anggota untuk dibandingkan pada tugas ini.
      </p>
    );
  }

  /*
   * T-REDESIGN-02: the comparison is now a ranking (rank-bars adapted from
   * 21st.dev), so it is sorted by score and one row leads.
   *
   * WHO LEADS — the important rule: the leader is the highest-scoring row that
   * is also ELIGIBLE. Taking `rows[0]` after a naive sort would hand the accent
   * highlight to a candidate excluded by R1–R5 whenever that candidate happens
   * to score highest, and the page would be saying "this is the winner" about a
   * row it has just marked "Tidak layak". The brief forbids that outright (§7).
   *
   * Sorting is presentation only: `rows` come from the engine already scored,
   * and nothing here recomputes or re-ranks the assignment itself. Ties are
   * broken by the engine's own order (primary first), which `sort` preserves
   * because it is stable.
   */
  const ranked = [...rows].sort((a, b) => b.total - a.total);
  const leaderId = ranked.find((r) => r.isEligible)?.memberId ?? null;

  const rankRows: RankRow[] = ranked.map((row) => {
    const status = candidateStatus(row);
    const plain = candidateEligibilityPlain(status);
    return {
      id: row.memberId,
      name: row.name,
      // The reason only earns a line when the row is NOT simply "eligible but
      // not the best" — that case is already obvious from the bar length.
      sublabel: !row.isEligible || row.isPrimary || row.isAlternative 
        ? `${plain.reason}${plain.code ? ` (${plain.code})` : ''}`
        : undefined,
      value: row.total,
      segments: components.map((component) => ({
        key: component.key,
        label: component.label,
        value: row[component.key],
        color: component.color,
      })),
      role: plain.label,
      roleColor: row.isEligible ? 'var(--ok)' : 'var(--warn)',
      isLeader: row.memberId === leaderId,
    };
  });

  return (
    <RankBars
      rows={rankRows}
      caption={`Peringkat kandidat untuk tugas ini, diurutkan dari skor tertinggi. Nilai total adalah skor akhir yang dipakai mesin, dan setiap komponen ditampilkan dengan bobot yang benar-benar diterapkan. Baris pemimpin adalah kandidat layak dengan skor tertinggi, bukan sekadar skor tertinggi.`}
      valueLabel="Skor kecocokan"
      formatValue={(v) => `${Math.round(v * 100)}%`}
      leaderLabel="Tertinggi"
      legend={components.map((c) => ({
        key: c.key,
        label: c.label,
        color: c.color,
        weight: c.weight,
      }))}
      footnote={
        <>
          <p>
            Panjang batang mengikuti skor akhir; potongannya adalah kontribusi tiap komponen.
            {isFallback
              ? ' Mode cadangan aktif: K tidak dihitung, sehingga bobot K 0%.'
              : ' Skor = 0,40K + 0,30S + 0,20C + 0,10M.'}
            {typeof capHours === 'number' && typeof idealLoad === 'number'
              ? ` Batas beban ${capHours.toFixed(2)} jam (1,25 × beban ideal ${idealLoad.toFixed(2)} jam).`
              : ''}
          </p>
          <p className="mt-1">
            Kelayakan ditentukan aturan, bukan oleh skor. Anggota berskor tinggi tetap tidak layak
            bila melewati batas beban atau tidak memenuhi kemampuan minimum. Penanda
            &ldquo;Tertinggi&rdquo; diberikan kepada kandidat layak dengan skor tertinggi, sehingga
            anggota yang gugur tidak pernah tampil sebagai pemenang. Status ditandai dengan teks,
            bukan hanya warna.
          </p>
        </>
      }
    />
  );
}
