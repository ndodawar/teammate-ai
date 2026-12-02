/**
 * T-6.08 — the member-profile save contract (FR-03).
 *
 * AUDIT FINDING (cause of the missing callback):
 * `member-profile-client.tsx` had a complete save path — Zod validation, PUT to
 * `/api/projects/[code]/members/[id]`, error banners, success banner, state
 * refresh — and then simply stopped. `grep -n "useRouter\|router\.\|redirect\|window.location"`
 * over the whole file returned **nothing**, and `app/` contains no navigation
 * call at all. The save worked; the return trip never existed. The user was left
 * staring at a green banner on a page with no exit except the header link, which
 * was easy to miss after a long form.
 *
 * Two smaller defects found alongside it:
 *   - no in-flight guard: `disabled={submitting}` sets the attribute, but a second
 *     `submit` event (Enter key, or a double click that lands before React
 *     re-renders) still ran the handler a second time;
 *   - the "did it really save?" question was never answered, so a 200 with a body
 *     that silently omitted the skills would still have reported success.
 *
 * This module holds the parts worth testing without a browser: response
 * normalisation, the verification that the response matches what was sent, and
 * the delay the success banner is visible for before navigating. The component
 * keeps the React state; nothing here touches `window` or `fetch`.
 */
import { memberProfileSchema } from '@/lib/validation';

export interface SkillItem {
  skill_name: string;
  skill_level: number;
  interest_level: number;
}

export interface ProfileFormValues {
  name: string;
  note: string;
  capacity: number | string;
  skills: SkillItem[];
}

/**
 * Coerce an API payload (or the form state) into the shape the form renders.
 *
 * Used for BOTH the initial GET and the PUT response. They used to be two copies
 * of the same mapping (`Number(...) || 3` twice), which is exactly how a display
 * bug survives in only one of the two paths.
 */
export function normalizeSkills(raw: unknown): SkillItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((s: Partial<SkillItem>) => ({
    skill_name: typeof s?.skill_name === 'string' ? s.skill_name : '',
    skill_level: Number(s?.skill_level) || 3,
    interest_level: Number(s?.interest_level) || 3,
  }));
}

export function normalizeProfile(json: unknown): ProfileFormValues {
  const j = (json ?? {}) as Record<string, unknown>;
  return {
    name: typeof j.name === 'string' ? j.name : '',
    note: typeof j.note === 'string' ? j.note : '',
    capacity: typeof j.capacity === 'number' || typeof j.capacity === 'string' ? j.capacity : 40,
    skills: normalizeSkills(j.skills),
  };
}

/**
 * Build the request body from form state.
 *
 * Empty note becomes `null` (the RPC stores NULL for "no note"); names and skill
 * names are trimmed. This is the same normalisation the component always did —
 * moved here so the tests exercise the real code path instead of a copy.
 */
export function buildProfilePayload(values: ProfileFormValues) {
  const trimmedNote = values.note.trim();
  return {
    name: values.name.trim(),
    note: trimmedNote === '' ? null : trimmedNote,
    capacity: Number(values.capacity),
    skills: values.skills.map((s) => ({
      skill_name: s.skill_name.trim(),
      skill_level: Number(s.skill_level),
      interest_level: Number(s.interest_level),
    })),
  };
}

export type ProfileValidation = { ok: true; payload: ReturnType<typeof buildProfilePayload> } | { ok: false; message: string };

/** Zhp validation with the same user-facing sentences the screen already used. */
export function validateProfile(values: ProfileFormValues): ProfileValidation {
  const payload = buildProfilePayload(values);
  const parsed = memberProfileSchema.safeParse(payload);
  if (!parsed.success) {
    const formatted = parsed.error.format();
    if (formatted.name?._errors.length) {
      return { ok: false, message: `Nama: ${formatted.name._errors.join(', ')}` };
    }
    if (formatted.capacity?._errors.length) {
      return { ok: false, message: 'Kapasitas waktu harus berupa angka bulat positif.' };
    }
    if (formatted.note?._errors.length) {
      return { ok: false, message: 'Catatan maksimal 300 karakter.' };
    }
    if (formatted.skills?._errors.length) {
      return { ok: false, message: 'Pastikan seluruh nama keterampilan terisi dengan benar.' };
    }
    return { ok: false, message: 'Data profil anggota tidak valid. Periksa kembali isian Anda.' };
  }
  return { ok: true, payload: parsed.data as ReturnType<typeof buildProfilePayload> };
}

/**
 * Did the server actually persist what we sent?
 *
 * A save is only "successful" if the response echo matches the request. Without
 * this, a 200 that dropped the skills (or wrote a different name) would still
 * navigate away and report success — which is precisely the failure mode the task
 * says not to assume away ("jangan menganggap penyimpanan berhasil hanya karena
 * tombol ditekan").
 *
 * Comparison is on the fields the user can edit, after the same normalisation:
 * trimmed name, note (null vs empty string are equivalent), numeric capacity, and
 * the ordered list of skills. Order matters because the RPC replaces rows in
 * order and the UI shows a numbered register.
 */
export function responseMatchesPayload(
  payload: ReturnType<typeof buildProfilePayload>,
  responseJson: unknown
): boolean {
  const saved = normalizeProfile(responseJson);

  if (saved.name.trim() !== payload.name) return false;
  if ((saved.note.trim() || null) !== (payload.note ?? null)) return false;
  if (Number(saved.capacity) !== payload.capacity) return false;
  if (saved.skills.length !== payload.skills.length) return false;

  return saved.skills.every((skill, i) => {
    const sent = payload.skills[i];
    return (
      skill.skill_name.trim() === sent.skill_name &&
      Number(skill.skill_level) === sent.skill_level &&
      Number(skill.interest_level) === sent.interest_level
    );
  });
}

/**
 * How long the success banner stays up before navigating.
 *
 * Not zero: the task requires the user to *see* confirmation, and a jump to the
 * roster with no visible acknowledgement reads as an unexplained navigation. Not
 * long either — the roster is one click away, so the banner is a receipt, not a
 * destination. The project already uses 1800ms for the copy confirmation
 * (result-client) and 2000ms for the share link, so this sits in the same band.
 */
export const SAVE_SUCCESS_DWELL_MS = 900;
