'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { RevealGroup, RevealItem } from '@/components/motion/reveal';
import { DURATION, EASE } from '@/lib/motion/tokens';
import { WorkspaceShell } from '@/components/ui/workspace-shell';
import { ShareProjectLink } from '@/components/ui/share-project-link';
import {
  Button,
  ButtonLink,
  Chip,
  FIELD,
  FIELD_LABEL,
  SectionMark,
  Star,
} from '@/components/ui/primitives';

interface MemberRow {
  id: string;
  name: string;
  /**
   * T-6.08: the roster endpoint returns the fields the profile screen edits, so
   * the table can show what was actually saved instead of asserting it. All
   * additive — `id` and `name` keep their meaning, and the optional fields below
   * are tolerated as absent so the list still renders against an older response.
   */
  capacity?: number | null;
  note?: string | null;
  skills?: Array<{ skill_name: string; skill_level: number; interest_level: number }>;
}

/*
 * Route `/p/[code]/members` — member roster (FR-02).
 *
 * Behaviour is unchanged: one GET on mount, one POST with `{ name }`, the same
 * client-side validation, the same 2-member readiness rule, no member cap.
 *
 * Visual language: Catalis. A Mist plate holds the roster register; an azure
 * tint marks the readiness state; the add form sits on the canvas with a
 * hairline, not in a floating card.
 */

export default function MembersClient({ code }: { code: string }) {
  const [name, setName] = useState('');
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reduced = usePrefersReducedMotion();

  /*
   * T-6.08 — the "fresh data" half of the return trip.
   *
   * `MemberProfileClient` now navigates back here after a successful save. The
   * roster component is remounted by that navigation, but `router.refresh()` was
   * called first and this page is `◐ Partial Prerender`, so relying on the mount
   * fetch alone would make the freshness of the table depend on router-cache
   * timing. Refetching whenever the document is shown again (which covers the
   * client-side return, a Back-navigation, and a bfcache restore) makes the
   * guarantee explicit: what is on screen is what the server has now.
   *
   * Deliberately not a poll: the roster only changes when this screen writes to
   * it, so there is nothing to poll for.
   */
  const loadMembers = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(code)}/members`, {
        // The roster is the one thing that must never be served from a cache
        // right after a save.
        cache: 'no-store',
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Gagal memuat daftar anggota.');
        return;
      }
      setError(null);
      setMembers(json);
    } catch {
      setError('Terjadi kesalahan jaringan.');
    } finally {
      setLoading(false);
    }
  }, [code]);

  useEffect(() => {
    /*
     * `void loadMembers()` was rejected by `react-hooks/set-state-in-effect`:
     * the fetch resolves asynchronously but the `try` body runs synchronously up
     * to the first `await`, and the rule cannot prove otherwise through a
     * `useCallback`. Deferring the call into a microtask makes the effect body
     * contain no synchronous state update at all — the honest shape of "this
     * fetch is an external subscription, its results arrive later".
     *
     * The `cancelled` flag prevents a response from a previous `code` writing
     * into the state of the current one.
     */
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) return loadMembers();
    });
    return () => {
      cancelled = true;
    };
  }, [loadMembers]);

  useEffect(() => {
    function refetchOnView() {
      // `visibilitychange` fires on tab switch; `pageshow` fires when the browser
      // restores the page from bfcache, where no React effect would run.
      if (document.visibilityState === 'visible') void loadMembers();
    }
    document.addEventListener('visibilitychange', refetchOnView);
    window.addEventListener('pageshow', refetchOnView);
    return () => {
      document.removeEventListener('visibilitychange', refetchOnView);
      window.removeEventListener('pageshow', refetchOnView);
    };
  }, [loadMembers]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmed = name.trim();
    if (!trimmed) {
      setError('Nama anggota wajib diisi.');
      return;
    }
    if (trimmed.length > 60) {
      setError('Nama anggota maksimal 60 karakter.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(code)}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      const json = await res.json();

      if (!res.ok) {
        setError(json.error || 'Gagal menambahkan anggota.');
        return;
      }

      setName('');
      await loadMembers();
    } catch {
      setError('Terjadi kesalahan jaringan. Periksa koneksi Anda.');
    } finally {
      setSubmitting(false);
    }
  }

  const ready = members.length >= 2;

  return (
    <WorkspaceShell
      code={code}
      actions={
        <>
          {/* T-6.07 / FR-01: the members roster is the page a share link lands
              on, and the moment the leader needs the link is while adding
              people — so the control belongs here, not only on the home page. */}
          <ShareProjectLink code={code} />
          {ready ? (
            <ButtonLink
              href={`/p/${encodeURIComponent(code)}/result`}
              variant="accent"
              size="sm"
            >
              Matriks rekomendasi →
            </ButtonLink>
          ) : null}
        </>
      }
    >
      <main className="mx-auto w-full max-w-[1240px] flex-1 px-6 pb-20 sm:px-8 lg:px-16">
        {/* Page statement. Same editorial voice as the homepage: a star, an
            eyebrow, one display line with a single italic champagne word. */}
        <RevealGroup className="flex flex-col justify-between gap-6 border-b border-line py-10 sm:flex-row sm:items-end lg:py-14">
          <div className="space-y-3">
            <RevealItem>
              <SectionMark>FR-02 · Anggota</SectionMark>
            </RevealItem>
            <RevealItem
              as="h1"
              className="display text-[clamp(1.9rem,3.6vw,2.75rem)] text-ink"
            >
              Anggota <span className="accent-word">kelompok</span>
            </RevealItem>
            <RevealItem as="p" className="max-w-[58ch] text-[13.5px] leading-relaxed text-muted">
              Tambahkan setiap anggota, lalu isi skill, minat, dan kapasitas jamnya. Minimal dua
              anggota diperlukan sebelum rekomendasi bisa dihitung. Tidak ada batas jumlah anggota.
            </RevealItem>
          </div>

          {/* Count + readiness, as two figures. The count is the page's largest
              number on purpose: it is the one quantity a reader checks at a
              glance, so it carries more weight than any card heading below it.

              T-REDESIGN-01: converted from two hand-rolled 30px numbers split by
              a hairline to the shared `glass-tile` + `stat-figure`/`stat-label`
              pair, matching the tasks page. Reason recorded in FASE 2: the same
              statistic was being re-invented at 28px here, 30px there and 24px in
              the matrix; one shared figure size is what makes the pages feel like
              one product. Values, order and the ready/test are unchanged. */}
          <RevealItem className="flex shrink-0 flex-wrap items-stretch gap-3">
            <div className="glass-tile glass-rim min-w-[132px] rounded-[var(--radius-card)] px-4 py-3">
              <p className="stat-label">Total</p>
              <p className="stat-figure mt-1.5 text-ink" data-numeric>
                {members.length}
              </p>
              <p className="mt-1 text-[10.5px] text-muted">anggota</p>
            </div>
            <div className="glass-tile glass-rim min-w-[132px] rounded-[var(--radius-card)] px-4 py-3">
              <p className="stat-label">Status</p>
              <p
                className={`mt-2 text-[13px] font-semibold leading-tight ${ready ? 'text-ok' : 'text-warn'}`}
              >
                {ready ? 'Cukup' : 'Butuh 1 lagi'}
              </p>
              <p className="mt-1 text-[10.5px] text-muted">untuk menghitung</p>
            </div>
          </RevealItem>
        </RevealGroup>

        {/*
          Group structure strip (T-5.04). The audit found this page completely
          static under scroll: it explained the roster with a table and nothing
          else. This bar is the one scroll-linked device, and it earns its place
          by answering the question the page is actually about: how many people
          are there, and how much of the group is ready. Each person is one
          segment; segments light up left to right as the section crosses the
          viewport. It is `aria-hidden` because every number in it is already
          present as real text beside it, and it is not rendered at all under
          reduced motion.
        */}
        <MemberStructureBar members={members.length} ready={ready} reduced={reduced} />


        <div className="grid grid-cols-1 items-start gap-8 pt-8 md:grid-cols-12 md:gap-10 lg:pt-10">
          {/* Add member. On the canvas, hairline outline, sticky while the
              roster scrolls past. */}
          <RevealGroup className="md:col-span-4 md:sticky md:top-24">
            <div className="glass-panel rounded-[var(--radius-card)] p-5">
              <div className="mb-4 flex items-center gap-2">
                <span aria-hidden="true" className="grid h-6 w-6 place-items-center rounded-[8px] bg-ink">
                  <Star className="h-2.5 w-2.5 text-accent-ink" />
                </span>
                <h2 className="heading text-[15px] text-ink">Anggota baru</h2>
              </div>

              <form onSubmit={handleSubmit} className="space-y-3" noValidate>
                <div className="space-y-1.5">
                  <label htmlFor="member-name" className={FIELD_LABEL}>
                    Nama panggilan <span className="text-danger">*</span>
                  </label>
                  <input
                    id="member-name"
                    type="text"
                    maxLength={60}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Contoh: Rani"
                    aria-invalid={Boolean(error)}
                    className={`${FIELD} h-10`}
                  />
                </div>

                {/* No `initial={false}`: it would suppress the entrance animation
                    of the *first* banner, which is exactly the common case. */}
                <AnimatePresence>
                  {error && (
                    <motion.p
                      key="err"
                      role="alert"
                      data-motion-reveal=""
                      initial={reduced ? false : { opacity: 0, y: -2 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={reduced ? undefined : { opacity: 0 }}
                      transition={{ duration: reduced ? 0 : DURATION.feedback, ease: EASE.out }}
                      className="rounded-[var(--radius-input)] bg-danger-surface px-3 py-2 text-[12px] font-medium text-danger shadow-[inset_0_0_0_1px_var(--danger)]"
                    >
                      {error}
                    </motion.p>
                  )}
                </AnimatePresence>

                <Button type="submit" variant="accent" size="md" disabled={submitting} className="w-full">
                  {submitting && (
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                    />
                  )}
                  {submitting ? 'Menyimpan…' : 'Tambah anggota'}
                </Button>
              </form>

              <p className="mt-4 border-t border-line pt-3 text-[11.5px] leading-relaxed text-muted">
                Setelah ditambahkan, buka profil anggota untuk mengisi skill 1–5, minat, dan
                kapasitas jam.
              </p>
            </div>
          </RevealGroup>

          {/* Roster register. A table, because this is a work tool: aligned
              columns beat cards when you scan six names for a missing profile. */}
          <div className="space-y-4 md:col-span-8">
            <div className="flex items-baseline justify-between">
              <h2 className="heading text-[15px] text-ink">Daftar & status profil</h2>
              <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-quiet" data-numeric>
                {members.length} baris
              </span>
            </div>

            {loading ? (
              <div
                className="surface-card glass-rim overflow-hidden rounded-[var(--radius-card)]"
                aria-busy="true"
              >
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between gap-4 border-b border-line px-5 py-4 last:border-b-0"
                  >
                    <div className="h-3 w-32 animate-pulse rounded bg-line" />
                    <div className="h-3 w-20 animate-pulse rounded bg-line" />
                  </div>
                ))}
              </div>
            ) : members.length === 0 ? (
              <div className="surface-card glass-rim rounded-[var(--radius-card)] px-6 py-10">
                <p className="heading text-[15px] text-ink">Belum ada anggota</p>
                <p className="mt-1.5 max-w-[52ch] text-[12.5px] leading-relaxed text-muted">
                  Mulai dengan menambahkan anggota pertama lewat formulir di samping. Minimal dua
                  anggota diperlukan untuk menghitung rekomendasi.
                </p>
              </div>
            ) : (
              // T-REDESIGN-01: the table becomes a glass panel, not a glass-solid
              // slab, and its rows become `glass-row`. The old `bg-mist` header
              // band was an opaque stripe inside an opaque card, which in a glass
              // system reads as a table pasted onto a sheet. The header now keeps
              // the panel's own material with a hairline under it, so the table is
              // one object rather than two stacked fills.
              <div className="surface-card glass-rim overflow-hidden rounded-[var(--radius-card)]">
                <table className="w-full text-left">
                  <caption className="sr-only">Daftar anggota kelompok</caption>
                  <thead>
                    <tr className="border-b border-line bg-[var(--glass-inset)] text-[10.5px] uppercase tracking-[0.1em] text-muted">
                      <th scope="col" className="w-10 px-3 py-2.5 font-medium sm:w-14 sm:px-5">
                        No
                      </th>
                      <th scope="col" className="px-3 py-2.5 font-medium sm:px-5">
                        Nama
                      </th>
                      {/* T-6.08: the skills actually saved for each member. The
                          page's whole point is "fill in skill, interest, hours",
                          so after returning from the profile the reader must be
                          able to see that the skills are there. */}
                      <th scope="col" className="hidden px-5 py-2.5 font-medium sm:table-cell">
                        Keterampilan
                      </th>
                      <th scope="col" className="px-3 py-2.5 text-right font-medium sm:px-5">
                        Profil
                      </th>
                    </tr>
                  </thead>
                  <RevealGroup as="tbody">
                    {members.map((member, index) => (
                      <RevealItem
                        as="tr"
                        key={member.id}
                        className="glass-row border-b border-line last:border-b-0"
                        data-interactive="true"
                      >
                        <td className="px-3 py-3 font-mono text-[11px] tabular-nums text-quiet sm:px-5" data-numeric>
                          {String(index + 1).padStart(2, '0')}
                        </td>
                        <td className="px-3 py-3 sm:px-5">
                          <span className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                            {member.name}
                          </span>
                          {typeof member.capacity === 'number' && (
                            <span className="ml-2 font-mono text-[10.5px] tabular-nums text-quiet" data-numeric>
                              {member.capacity} jam/mgg
                            </span>
                          )}
                          {/* Narrow screens have no room for a skills column, so
                              the same information is stacked under the name
                              instead of being dropped. */}
                          {member.skills && member.skills.length > 0 && (
                            <span className="mt-1 flex flex-wrap gap-1 sm:hidden">
                              {member.skills.map((skill, skillIndex) => (
                                <span
                                  key={`${skill.skill_name}-${skillIndex}`}
                                  className="inline-flex items-center gap-1 rounded-full bg-mist px-2 py-0.5 text-[10.5px] text-muted shadow-[inset_0_0_0_1px_var(--line)]"
                                >
                                  {skill.skill_name}
                                  <span className="font-mono text-[9.5px] tabular-nums" data-numeric>
                                    {skill.skill_level}/{skill.interest_level}
                                  </span>
                                </span>
                              ))}
                            </span>
                          )}
                        </td>
                        <td className="hidden px-5 py-3 sm:table-cell" data-testid={`member-skills-${member.id}`}>
                          {member.skills && member.skills.length > 0 ? (
                            <span className="flex flex-wrap gap-1">
                              {member.skills.map((skill, skillIndex) => (
                                <span
                                  key={`${skill.skill_name}-${skillIndex}`}
                                  className="inline-flex items-center gap-1 rounded-full bg-mist px-2 py-0.5 text-[11px] text-ink shadow-[inset_0_0_0_1px_var(--line)]"
                                  title={`Kemampuan ${skill.skill_level}/5 · Minat ${skill.interest_level}/5`}
                                >
                                  {skill.skill_name}
                                  <span className="font-mono text-[10px] tabular-nums text-muted" data-numeric>
                                    {skill.skill_level}/{skill.interest_level}
                                  </span>
                                </span>
                              ))}
                            </span>
                          ) : (
                            <span className="text-[11.5px] text-quiet">Belum diisi</span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-right sm:px-5">
                          <Link
                            href={`/p/${encodeURIComponent(code)}/members/${encodeURIComponent(member.id)}`}
                            className="inline-flex h-7 items-center gap-1 rounded-full bg-card px-3 text-[11.5px] font-medium text-ink shadow-[inset_0_0_0_1px_var(--line-strong)] transition-[box-shadow,background-color] duration-200 hover:bg-accent-tint hover:text-accent hover:shadow-[inset_0_0_0_1px_var(--accent)]"
                          >
                            Atur profil
                            <span aria-hidden="true">→</span>
                          </Link>
                        </td>
                      </RevealItem>
                    ))}
                  </RevealGroup>
                </table>
              </div>
            )}

            {ready && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-card)] bg-accent-tint px-5 py-4">
                <div className="flex items-center gap-2.5">
                  <Star className="h-3 w-3" />
                  <p className="text-[12.5px] leading-relaxed text-ink">
                    Anggota sudah cukup. Lanjutkan menyusun daftar tugas proyek.
                  </p>
                </div>
                <ButtonLink href={`/p/${encodeURIComponent(code)}/tasks`} variant="solid" size="sm">
                  Kelola tugas →
                </ButtonLink>
              </div>
            )}

            {!ready && members.length > 0 && (
              <div className="flex flex-wrap items-center gap-2.5 text-[12px] leading-relaxed text-muted">
                <Chip tone="muted">Butuh {2 - members.length} anggota lagi</Chip>
                <span>Rekomendasi membandingkan antaranggota, jadi minimal dua orang diperlukan.</span>
              </div>
            )}
          </div>
        </div>
      </main>
    </WorkspaceShell>
  );
}

/**
 * Group structure strip: one segment per member.
 *
 * It sits directly under the page statement because it is orientation, not
 * data: at a glance the reader sees the size of the group and whether it is
 * ready. Segments fill left to right on a single in-view pass.
 *
 * The fill is a `whileInView` entrance rather than a scroll-linked scale. This
 * was measured, not assumed: the members page has zero scrollable distance at
 * 1440x900 (and only 48px at 700px tall), so any scroll-linked bar was pinned at
 * one value and read as static. A one-shot draw communicates the same thing and
 * always completes. Under reduced motion the segments render at full width with
 * no animation.
 */
function MemberStructureBar({
  members,
  ready,
  reduced,
}: {
  members: number;
  ready: boolean;
  reduced: boolean;
}) {
  // Enough segments to read as a group without turning into a data chart.
  const segments = Math.max(members, 2);
  const summary = `${members} anggota${ready ? ' · siap dihitung' : ' · belum cukup'}`;

  if (reduced) {
    return (
      <div className="mt-8 flex items-center gap-3">
        <span className="eyebrow">Struktur</span>
        <span className="font-mono text-[11.5px] tabular-nums text-muted" data-numeric>
          {summary}
        </span>
      </div>
    );
  }

  return (
    <div className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-2">
      <span className="eyebrow shrink-0">Struktur</span>
      <span aria-hidden="true" className="flex min-w-0 flex-1 items-center gap-1">
        {Array.from({ length: segments }).map((_, i) => (
          <motion.span
            key={i}
            className="h-1 flex-1 origin-left rounded-full"
            data-motion-scroll=""
            style={{
              backgroundColor: 'var(--accent-strong)',
              opacity: 0.45 + 0.55 * (i / segments),
            }}
            initial={{ scaleX: 0 }}
            whileInView={{ scaleX: 1 }}
            viewport={{ once: true, amount: 0.6 }}
            transition={{ duration: DURATION.reveal, ease: EASE.out, delay: i * 0.06 }}
          />
        ))}
      </span>
      <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-muted" data-numeric>
        {summary}
      </span>
    </div>
  );
}
