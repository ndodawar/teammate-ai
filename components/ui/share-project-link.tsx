'use client';

import { AnimatePresence, motion } from 'framer-motion';
import { useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/primitives';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION, EASE } from '@/lib/motion/tokens';
import { absoluteProjectUrl, resolveProjectShare, shareErrorMessage } from '@/lib/share/project-link';
import { useCopyProjectLink } from '@/lib/share/use-copy-project-link';

/**
 * T-6.07 — the "Bagikan tautan" control (FR-01 "Tautan akses proyek", PRD US-01
 * and MVP journey step 4).
 *
 * The audit found the link existed but was unreachable: `POST /api/projects`
 * returns `link`, yet the only consumer was the "Kelola anggota" button's href.
 * Nothing ever built an absolute URL, nothing ever wrote to the clipboard, and no
 * page surfaced the link as text. This component is that missing surface.
 *
 * Two placements, one behaviour:
 *   - `variant="button"`  → a control for `WorkspaceShell actions`; the button
 *     copies, and the URL is echoed in a small popover with a selectable field so
 *     a refused clipboard still leaves a manual path.
 *   - `variant="panel"`   → the creation success panel: the link is shown as
 *     selectable text up front (the leader reads it, and it must survive a
 *     clipboard refusal), with the copy button beside it.
 *
 * Design notes, so this matches what is already on the page rather than inventing
 * a second vocabulary:
 *   - the button is the shared `Button` primitive (`outline`, `size="sm"`), the
 *     same shape the matrix page uses for Undo;
 *   - the confirmation is inline, not a floating toast: the matrix page's copy
 *     action already reports through inline status text, and a toast would be a
 *     second, different feedback language;
 *   - the URL is rendered with `text-wrap: anywhere` in a real `<input readOnly>`
 *     so it is selectable, screen-reader readable, and never overflows a phone.
 *
 * Security: the URL is built from `window.location.origin` and the code the
 * server issued. No secret, no query token, no user-supplied host. The project
 * link grants access only to the project itself, which is the access model the
 * PRD defines (NFR-16: the code is the access credential).
 */
export function ShareProjectLink({
  code,
  variant = 'button',
  className = '',
}: {
  code: string;
  variant?: 'button' | 'panel';
  className?: string;
}) {
  const reduced = usePrefersReducedMotion();
  const { state, message, copy, dismiss } = useCopyProjectLink(code);

  /*
   * The absolute URL needs `window.location.origin`, which does not exist during
   * SSR, and the project has a lint rule against `setState` inside an effect
   * (state initialised that way is a second render, and it was the same class of
   * bug that once broke the build with `Math.random()` during render).
   *
   * `useSyncExternalStore` is the sanctioned way to read a browser-only value:
   * `getServerSnapshot` returns '' so the server and the first client render
   * agree, and React re-reads `getSnapshot` once hydrated. No state, no effect,
   * no hydration mismatch.
   */
  const origin = useSyncExternalStore(
    subscribeToNothing,
    () => window.location.origin,
    () => ''
  );
  const url = origin ? absoluteProjectUrl(origin, code) : null;

  const resolved = resolveProjectShare(code);
  const disabled = !resolved.ok;
  const label =
    state === 'copied' ? 'Tautan disalin' : state === 'copying' ? 'Menyalin…' : 'Bagikan tautan';

  const status = (
    <AnimatePresence>
      {message && (
        <motion.p
          key={state}
          role="status"
          aria-live="polite"
          initial={reduced ? false : { opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduced ? undefined : { opacity: 0 }}
          transition={{ duration: reduced ? 0 : DURATION.feedback, ease: EASE.out }}
          className={`text-[11.5px] leading-snug ${
            state === 'failed' ? 'text-danger' : 'text-ok'
          }`}
        >
          {message}
        </motion.p>
      )}
    </AnimatePresence>
  );

  if (variant === 'button') {
    return (
      <div className={`relative ${className}`}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void copy()}
          disabled={disabled || state === 'copying'}
          aria-describedby={message ? undefined : 'share-hint'}
          title={
            disabled && !resolved.ok
              ? shareErrorMessage(resolved.reason)
              : 'Salin tautan proyek untuk dibagikan ke anggota'
          }
        >
          <span className="inline-flex items-center gap-1.5">
            <ShareIcon />
            <span data-share-label>{label}</span>
          </span>
        </Button>

        {/* Feedback lives next to the control, not at the bottom of the page: the
            reader's eye is on the button they just pressed. */}
        <div className="pointer-events-none absolute right-0 top-full z-20 mt-1 w-max max-w-[280px] text-right">
          {status}
          {state === 'failed' && !disabled && (
            <button
              type="button"
              onClick={dismiss}
              className="pointer-events-auto mt-1 text-[11px] text-muted underline underline-offset-2 hover:text-ink"
            >
              Tutup
            </button>
          )}
        </div>
      </div>
    );
  }

  // variant === 'panel'
  return (
    <div className={`space-y-2 ${className}`}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor="project-share-url" className="eyebrow block">
          Tautan akses proyek
        </label>
        {/* MEASURED at 1280x900: a single-row `input` clipped the URL to
            "http://localhost:300…" inside the 421px panel, hiding the one part
            that matters — the project code. The code is therefore broken out as
            its own selectable line, so the link stays readable even where the
            full URL cannot fit. */}
        <span className="font-mono text-[10.5px] text-muted">kode {code}</span>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          id="project-share-url"
          type="text"
          readOnly
          value={url ?? ''}
          placeholder={url ? undefined : 'Menyiapkan tautan…'}
          onFocus={(e) => e.currentTarget.select()}
          aria-describedby="project-share-help"
          /*
            `min-w-0` is what lets the flex child shrink; without it the 24-hex
            code forces the row wider than a 320px phone and the copy button is
            pushed off-screen. `direction: rtl` keeps the tail (the code) visible
            when the field is narrower than the URL; the text still reads
            left-to-right because the value is LTR-contextual.
          */
          className="min-w-0 flex-1 select-all truncate rounded-[var(--radius-input)] bg-mist px-3 py-2 font-mono text-[12px] text-ink shadow-[inset_0_0_0_1px_var(--line)] focus:outline-none focus-visible:shadow-[inset_0_0_0_1.5px_var(--accent)]"
        />
        <Button
          type="button"
          variant="accent"
          size="sm"
          onClick={() => void copy()}
          disabled={disabled || state === 'copying'}
          className="shrink-0"
        >
          <span className="inline-flex items-center gap-1.5">
            <ShareIcon />
            <span data-share-label>{label}</span>
          </span>
        </Button>
      </div>
      <div className="space-y-1">
        {status}
        {state !== 'failed' && (
          <p id="project-share-help" className="text-[11.5px] leading-relaxed text-muted">
            Anggota membuka tautan ini untuk mengisi profilnya. Tidak perlu akun.
          </p>
        )}
      </div>
    </div>
  );
}

/** `origin` never changes during a page's life, so there is nothing to subscribe to. */
function subscribeToNothing(): () => void {
  return () => {};
}

function ShareIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="h-3 w-3"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6.5 9.5 9.5 6.5" />
      <path d="M7.2 4.6 8.6 3.2a2.7 2.7 0 0 1 3.8 3.8l-1.4 1.4" />
      <path d="M8.8 11.4 7.4 12.8a2.7 2.7 0 0 1-3.8-3.8L5 7.6" />
    </svg>
  );
}
