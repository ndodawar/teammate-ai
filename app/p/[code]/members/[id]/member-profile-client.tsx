'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION, EASE } from '@/lib/motion/tokens';
import {
  SAVE_SUCCESS_DWELL_MS,
  normalizeProfile,
  responseMatchesPayload,
  validateProfile,
  type SkillItem,
} from '@/lib/profile/save-profile';
import { WorkspaceShell } from '@/components/ui/workspace-shell';
import { ShareProjectLink } from '@/components/ui/share-project-link';
import { RevealGroup, RevealItem } from '@/components/motion/reveal';
import {
  Button,
  ButtonLink,
  FIELD,
  FIELD_LABEL,
  Panel,
  SectionMark,
} from '@/components/ui/primitives';

/*
 * Route `/p/[code]/members/[id]` — member profile (FR-03). Same validation,
 * same endpoints, same field limits. Restyled only: the skill rows become
 * numbered registers, the level pickers keep their native <select> so keyboard
 * and mobile behaviour is untouched.
 */

const LEVEL_LABEL = ['Pemula', 'Dasar', 'Menengah', 'Mahir', 'Ahli'];
const INTEREST_LABEL = ['Sangat Rendah', 'Rendah', 'Sedang', 'Tinggi', 'Sangat Tinggi'];

export default function MemberProfileClient({ code, id }: { code: string; id: string }) {
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [capacity, setCapacity] = useState<number | string>(40);
  const [skills, setSkills] = useState<SkillItem[]>([]);

  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  /*
   * H1-02 / K-1(b): the API saves the profile and returns any skill the engine
   * cannot resolve. Shown as a standing notice, not an error, because the save
   * succeeded; the user needs to know the label will never match a task.
   */
  const [skillWarnings, setSkillWarnings] = useState<string[]>([]);
  const reduced = usePrefersReducedMotion();

  const router = useRouter();

  /*
   * T-6.08 — the in-flight guard.
   *
   * `disabled={submitting}` is a UX signal, not a lock: React only re-renders
   * after the event handler yields, so pressing Enter while the request is in
   * flight (or double-clicking before the first render lands) could run
   * `handleSubmit` a second time and issue a second PUT. A ref is checked and
   * set synchronously, which is the property a state variable does not have.
   */
  const submittingRef = useRef(false);

  /*
   * The navigation timer. Kept in a ref for two reasons: a second save must not
   * schedule a second navigation, and unmounting before the dwell elapses must
   * cancel it, not fire it against a page that no longer exists.
   */
  const navigateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (navigateTimer.current) clearTimeout(navigateTimer.current);
    };
  }, []);

  useEffect(() => {
    async function loadProfile() {
      try {
        setLoading(true);
        setFetchError(null);
        const res = await fetch(
          `/api/projects/${encodeURIComponent(code)}/members/${encodeURIComponent(id)}`
        );
        const json = await res.json();

        if (!res.ok) {
          setFetchError(json.error || 'Gagal memuat profil anggota.');
          return;
        }

        const loaded = normalizeProfile(json);
        setName(loaded.name);
        setNote(loaded.note);
        setCapacity(loaded.capacity);
        setSkills(loaded.skills);
      } catch {
        setFetchError('Terjadi kesalahan jaringan saat memuat data.');
      } finally {
        setLoading(false);
      }
    }

    void loadProfile();
  }, [code, id]);

  function handleAddSkill() {
    setSkills((prev) => [...prev, { skill_name: '', skill_level: 3, interest_level: 3 }]);
  }

  function handleRemoveSkill(index: number) {
    setSkills((prev) => prev.filter((_, i) => i !== index));
  }

  function handleSkillChange<K extends keyof SkillItem>(
    index: number,
    field: K,
    value: SkillItem[K]
  ) {
    setSkills((prev) =>
      prev.map((item, i) => (i === index ? { ...item, [field]: value } : item))
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    /*
     * The guard comes before anything else, including the state resets: a
     * repeated submit must not even clear the success banner that the first,
     * still-running save is about to show.
     */
    if (submittingRef.current) return;

    setSubmitError(null);
    setSuccessMessage(null);
    setSkillWarnings([]);

    const checked = validateProfile({ name, note, capacity, skills });
    if (!checked.ok) {
      setSubmitError(checked.message);
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(code)}/members/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(checked.payload),
        }
      );

      const json = await res.json();
      if (!res.ok) {
        // No navigation on failure: the form keeps every value the user typed,
        // so the retry is a second press of the same button.
        setSubmitError(json.error || 'Gagal memperbarui profil anggota.');
        return;
      }

      /*
       * T-6.08: a 200 is not proof the profile was saved. The response must echo
       * the name, capacity, note and *the ordered skills* that were sent. If it
       * does not, the screen must say so and stay put — navigating away would
       * hide the discrepancy behind a green banner.
       */
      if (!responseMatchesPayload(checked.payload, json)) {
        setSubmitError(
          'Server tidak mengonfirmasi data yang tersimpan. Muat ulang halaman untuk memeriksa, lalu simpan kembali.'
        );
        return;
      }

      // Show the server's own version of the profile, not our optimistic copy.
      const saved = normalizeProfile(json);
      setName(saved.name);
      setNote(saved.note);
      setCapacity(saved.capacity);
      setSkills(saved.skills);

      const warnings = Array.isArray(json.warnings) ? json.warnings : [];
      setSkillWarnings(warnings);
      setSuccessMessage('Profil anggota berhasil disimpan. Kembali ke daftar anggota…');

      /*
       * The callback the audit found missing.
       *
       * The roster is the page this screen is a child of, and it is rendered by
       * `members-client.tsx`, which refetches whenever it is shown — so the
       * return trip is also the data refresh. `router.push` (not `replace`):
       * "kembali ke daftar" is a forward move in the workspace, and the browser's
       * Back button should return to the profile that was just edited.
       *
       * Delayed by `SAVE_SUCCESS_DWELL_MS` so the confirmation is actually read;
       * `router.refresh()` revalidates the roster's server data before the
       * client navigates, so a cached render cannot show stale rows.
       */
      navigateTimer.current = setTimeout(() => {
        router.refresh();
        router.push(`/p/${encodeURIComponent(code)}/members`);
      }, SAVE_SUCCESS_DWELL_MS);
    } catch {
      setSubmitError('Terjadi kesalahan jaringan. Periksa koneksi Anda.');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <WorkspaceShell code={code}>
        <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-12 sm:px-8" aria-busy="true">
          <div className="space-y-3">
            <div className="h-3 w-24 animate-pulse rounded bg-line" />
            <div className="h-8 w-56 animate-pulse rounded bg-line" />
          </div>
          <p className="mt-4 font-mono text-[11.5px] text-quiet">Memuat profil anggota…</p>
        </main>
      </WorkspaceShell>
    );
  }

  if (fetchError) {
    return (
      <WorkspaceShell code={code}>
        <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-12 sm:px-8">
          <div
            role="alert"
            className="space-y-3 rounded-[var(--radius-card)] bg-danger-surface p-5 shadow-[inset_0_0_0_1px_var(--danger)]"
          >
            <p className="text-[13px] text-danger">{fetchError}</p>
            <ButtonLink href={`/p/${encodeURIComponent(code)}/members`} variant="danger" size="sm">
              Kembali ke daftar anggota
            </ButtonLink>
          </div>
        </main>
      </WorkspaceShell>
    );
  }

  return (
    <WorkspaceShell
      code={code}
      actions={
        <>
          {/* T-6.07 / FR-01: a member who opened the link to fill in their
              profile may need to pass it on to someone who has not joined yet. */}
          <ShareProjectLink code={code} />
          <ButtonLink
            href={`/p/${encodeURIComponent(code)}/members`}
            variant="outline"
            size="sm"
          >
            ← Daftar anggota
          </ButtonLink>
        </>
      }
    >
      <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-10 sm:px-8 sm:py-14">
        <RevealGroup className="space-y-3 border-b border-line pb-7">
          <RevealItem>
            <SectionMark>FR-03 · Profil</SectionMark>
          </RevealItem>
          <RevealItem as="h1" className="display text-[clamp(1.75rem,3.4vw,2.4rem)] text-ink">
            Profil <span className="accent-word">anggota</span>
          </RevealItem>
          <RevealItem as="p" className="max-w-[62ch] text-[13.5px] leading-relaxed text-muted">
            Atur nama panggilan, ketersediaan waktu, catatan, dan daftar keterampilan anggota untuk
            keperluan perhitungan rekomendasi tugas.
          </RevealItem>
        </RevealGroup>

        <div className="space-y-3 pt-6">
          {/* No `initial={false}`: it would suppress the entrance animation of the
              first banner, which is exactly the common case. */}
          <AnimatePresence mode="popLayout">
            {successMessage && (
              <motion.div
                key="ok"
                role="status"
                data-motion-reveal=""
                initial={reduced ? false : { opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduced ? undefined : { opacity: 0 }}
                transition={{ duration: reduced ? 0 : DURATION.feedback, ease: EASE.out }}
                className="rounded-[var(--radius-input)] bg-ok-surface px-3.5 py-2.5 text-[12.5px] font-medium text-ok shadow-[inset_0_0_0_1px_var(--ok)]"
              >
                {successMessage}
              </motion.div>
            )}
            {skillWarnings.length > 0 && (
              <motion.div
                key="warn"
                role="status"
                data-testid="skill-taxonomy-warning"
                data-motion-reveal=""
                initial={reduced ? false : { opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduced ? undefined : { opacity: 0 }}
                transition={{ duration: reduced ? 0 : DURATION.feedback, ease: EASE.out }}
                className="rounded-[var(--radius-input)] bg-warn-surface px-3.5 py-2.5 text-[12.5px] leading-relaxed text-warn shadow-[inset_0_0_0_1px_var(--warn)]"
              >
                {skillWarnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
              </motion.div>
            )}
            {submitError && (
              <motion.div
                key="err"
                role="alert"
                data-motion-reveal=""
                initial={reduced ? false : { opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduced ? undefined : { opacity: 0 }}
                transition={{ duration: reduced ? 0 : DURATION.feedback, ease: EASE.out }}
                className="rounded-[var(--radius-input)] bg-danger-surface px-3.5 py-2.5 text-[12.5px] font-medium text-danger shadow-[inset_0_0_0_1px_var(--danger)]"
              >
                {submitError}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 pt-4" noValidate>
          {/* Identity + capacity */}
          <Panel eyebrow="Identitas" title="Data dasar" bodyClassName="space-y-4 p-5">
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
                required
                className={`${FIELD} h-10`}
              />
              <span className="block font-mono text-[10.5px] tabular-nums text-muted" data-numeric>
                {name.length}/60 karakter
              </span>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="member-capacity" className={FIELD_LABEL}>
                Kapasitas waktu (jam per minggu) <span className="text-danger">*</span>
              </label>
              <input
                id="member-capacity"
                type="number"
                min={1}
                step={1}
                value={capacity}
                onChange={(e) => setCapacity(e.target.value)}
                required
                className={`${FIELD} h-10 font-mono tabular-nums sm:w-48`}
              />
              <p className="text-[11px] leading-relaxed text-muted">
                Estimasi total jam kerja yang dapat dialokasikan anggota per minggu (minimal 1 jam).
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="member-note" className={FIELD_LABEL}>
                Catatan tambahan (opsional)
              </label>
              <textarea
                id="member-note"
                maxLength={300}
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Contoh: Preferensi pengerjaan tugas frontend atau penulisan dokumen."
                className={`${FIELD} resize-y py-2.5 leading-relaxed`}
              />
              <span className="block font-mono text-[10.5px] tabular-nums text-muted" data-numeric>
                {note.length}/300 karakter
              </span>
            </div>
          </Panel>

          {/* Skills register */}
          <Panel
            eyebrow="FR-03"
            title="Daftar keterampilan"
            bodyClassName="space-y-3 p-5"
            action={
              <Button type="button" variant="outline" size="sm" onClick={handleAddSkill}>
                + Tambah keterampilan
              </Button>
            }
          >
            <p className="text-[11.5px] leading-relaxed text-muted">
              Tentukan keterampilan, tingkat kemampuan (1–5), dan minat (1–5).
            </p>

            {skills.length === 0 ? (
              <div className="rounded-[var(--radius-input)] bg-mist px-4 py-7 text-center shadow-[inset_0_0_0_1px_var(--line)]">
                <p className="heading text-[13.5px] text-ink">Belum ada keterampilan</p>
                <p className="mt-1 text-[11.5px] text-muted">
                  Klik tombol di atas untuk menambahkan.
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-line overflow-hidden rounded-[var(--radius-input)] bg-mist shadow-[inset_0_0_0_1px_var(--line)]">
                {skills.map((skill, index) => (
                  <li key={index} className="p-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                      <span
                        aria-hidden="true"
                        className="mt-2.5 hidden font-mono text-[11px] tabular-nums text-quiet sm:block"
                        data-numeric
                      >
                        {String(index + 1).padStart(2, '0')}
                      </span>

                      <div className="flex-1 space-y-2.5">
                        <div className="space-y-1">
                          <label
                            htmlFor={`skill-name-${index}`}
                            className="block text-[10.5px] font-medium uppercase tracking-[0.1em] text-muted"
                          >
                            Keterampilan #{index + 1}
                          </label>
                          <input
                            id={`skill-name-${index}`}
                            type="text"
                            value={skill.skill_name}
                            onChange={(e) => handleSkillChange(index, 'skill_name', e.target.value)}
                            placeholder="Contoh: Frontend, Python, Desain UI"
                            className={`${FIELD} h-9`}
                          />
                        </div>

                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label
                              htmlFor={`skill-level-${index}`}
                              className="block text-[10.5px] font-medium uppercase tracking-[0.1em] text-muted"
                            >
                              Kemampuan (1–5)
                            </label>
                            <select
                              id={`skill-level-${index}`}
                              value={skill.skill_level}
                              onChange={(e) =>
                                handleSkillChange(index, 'skill_level', Number(e.target.value))
                              }
                              className={`${FIELD} h-9 cursor-pointer pr-8 font-mono tabular-nums`}
                            >
                              {LEVEL_LABEL.map((label, i) => (
                                <option key={label} value={i + 1}>
                                  {i + 1} - {label}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="space-y-1">
                            <label
                              htmlFor={`interest-level-${index}`}
                              className="block text-[10.5px] font-medium uppercase tracking-[0.1em] text-muted"
                            >
                              Minat (1–5)
                            </label>
                            <select
                              id={`interest-level-${index}`}
                              value={skill.interest_level}
                              onChange={(e) =>
                                handleSkillChange(index, 'interest_level', Number(e.target.value))
                              }
                              className={`${FIELD} h-9 cursor-pointer pr-8 font-mono tabular-nums`}
                            >
                              {INTEREST_LABEL.map((label, i) => (
                                <option key={label} value={i + 1}>
                                  {i + 1} - {label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      </div>

                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        onClick={() => handleRemoveSkill(index)}
                        className="self-end sm:self-start"
                        aria-label={`Hapus keterampilan ${skill.skill_name || index + 1}`}
                      >
                        Hapus
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {/* Actions */}
          <div className="flex flex-col-reverse items-stretch justify-end gap-2.5 border-t border-line pt-5 sm:flex-row sm:items-center">
            <Link
              href={`/p/${encodeURIComponent(code)}/members`}
              className="inline-flex h-9 items-center justify-center rounded-full bg-card px-4 text-[12.5px] font-medium text-ink shadow-[inset_0_0_0_1px_var(--line-strong)] transition-[box-shadow,background-color] duration-200 hover:bg-mist hover:shadow-[inset_0_0_0_1px_var(--ink)]"
            >
              Batal
            </Link>
            <Button
              type="submit"
              variant="accent"
              disabled={submitting}
              className="px-5"
              /* The screen is authoritative about the in-flight state for assistive
                 tech too, not just visually: `aria-busy` announces that a save is
                 running, and the disabled attribute prevents the pointer path while
                 `submittingRef` prevents the keyboard one. */
              aria-busy={submitting}
            >
              {submitting ? (
                <span className="inline-flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
                  />
                  Menyimpan…
                </span>
              ) : (
                'Simpan profil'
              )}
            </Button>
          </div>
        </form>
      </main>
    </WorkspaceShell>
  );
}
