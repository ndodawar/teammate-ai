'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { motion } from 'framer-motion';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION, EASE } from '@/lib/motion/tokens';

type Pref = 'light' | 'dark' | 'system';
const STORAGE_KEY = 'theme_preference';

function readPref(): Pref {
  if (typeof window === 'undefined') return 'system';
  const stored = window.localStorage.getItem(STORAGE_KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

function resolve(pref: Pref): 'light' | 'dark' {
  if (pref === 'dark') return 'dark';
  if (pref === 'light') return 'light';
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/*
 * The theme preference is external state that lives outside React: a
 * localStorage key plus (for 'system') the OS colour-scheme media query. The
 * pre-hydration script in app/layout.tsx is what actually puts `data-theme` on
 * <html> before first paint, so this hook only has to observe.
 *
 * `useSyncExternalStore` is the right primitive here — it reads that external
 * state without the cascading re-render a setState-inside-effect would cause,
 * and it gives SSR a stable snapshot so hydration can't disagree.
 */
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  // The OS query matters only while the stored preference is 'system'; firing
  // unconditionally is harmless because readPref/readApplied are pure reads.
  media.addEventListener('change', onChange);
  window.addEventListener('storage', onChange);
  return () => {
    listeners.delete(onChange);
    media.removeEventListener('change', onChange);
    window.removeEventListener('storage', onChange);
  };
}

// Server and first client render agree on 'system' → 'light', matching what
// layout.tsx assumes before the media query is consulted.
const getServerSnapshot = (): Pref => 'system';

function usePref(): Pref {
  return useSyncExternalStore(subscribe, readPref, getServerSnapshot);
}

function useResolved(pref: Pref): 'light' | 'dark' {
  const getResolved = useCallback(() => resolve(pref), [pref]);
  const getServerResolved = useCallback((): 'light' | 'dark' => 'light', []);
  return useSyncExternalStore(subscribe, getResolved, getServerResolved);
}

type ThemeToggleProps = {
  className?: string;
};

/**
 * Light / dark switch (DESIGN.md §7).
 *
 * The glyph is the sun/moon from Skiper UI's "ThemeToggleButton2" (clip-path
 * reveal): in light mode a sun with rays; in dark mode the rays collapse and the
 * disc slides out of frame, leaving a crescent. Rebuilt here rather than copied
 * so it drives the product's real theme state instead of animating a private
 * `useState` the rest of the app never sees.
 *
 * Theme source of truth is unchanged: `data-theme` on <html>, persisted under
 * `theme_preference`, applied before first paint by app/layout.tsx. The third
 * state ('system') follows the OS and is what the user gets until they press it.
 */
export function ThemeToggle({ className = '' }: ThemeToggleProps) {
  const pref = usePref();
  const resolved = useResolved(pref);
  const reduced = usePrefersReducedMotion();

  function toggle() {
    // A single press always yields an explicit preference; the third click
    // returns to following the system.
    const next: Pref =
      pref === 'system'
        ? resolved === 'dark'
          ? 'light'
          : 'dark'
        : pref === 'dark'
          ? 'light'
          : 'system';

    const nextResolved = resolve(next);
    document.documentElement.setAttribute('data-theme', nextResolved);
    window.localStorage.setItem(STORAGE_KEY, next);
    // Tell every subscriber (this toggle included) to re-read; `storage` does
    // not fire in the tab that made the change.
    emit();
  }

  const label =
    pref === 'system'
      ? `Ikuti sistem (${resolved === 'dark' ? 'gelap' : 'terang'}) — klik untuk beralih`
      : pref === 'dark'
        ? 'Mode gelap aktif — klik untuk beralih ke terang'
        : 'Mode terang aktif — klik untuk mengikuti sistem';

  const isDark = resolved === 'dark';

  return (
    <motion.button
      type="button"
      onClick={toggle}
      tabIndex={0}
      whileTap={reduced ? undefined : { scale: 0.94 }}
      transition={{ duration: DURATION.feedback, ease: EASE.out }}
      aria-label={label}
      title={label}
      className={`relative grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted transition-colors duration-150 hover:bg-surface hover:text-ink cursor-pointer ${className}`}
    >
      <span aria-hidden="true" className="relative block h-[15px] w-[15px]">
        <svg viewBox="0 0 32 32" fill="none" className="absolute inset-0 h-[15px] w-[15px] overflow-visible">
          {/*
            The clip path is what turns the disc into a crescent: in dark mode it
            slides up and left so it only eats the top-left of the disc.
          */}
          <clipPath id="skiper-theme-toggle-clip">
            <motion.path
              animate={{ y: isDark ? 10 : 0, x: isDark ? -12 : 0 }}
              transition={{ duration: reduced ? 0 : DURATION.data, ease: EASE.out }}
              d="M0-5h30a1 1 0 0 0 9 13v24H0Z"
            />
          </clipPath>

          <g clipPath="url(#skiper-theme-toggle-clip)">
            {/* the disc itself; grows slightly when it becomes the moon */}
            <motion.circle
              animate={{ r: isDark ? 10 : 8 }}
              transition={{ duration: reduced ? 0 : DURATION.data, ease: EASE.out }}
              cx="16"
              cy="16"
              fill="currentColor"
            />

            {/* sun rays: rotate away, shrink and fade when the moon appears */}
            <motion.g
              animate={{ rotate: isDark ? -100 : 0, scale: isDark ? 0.5 : 1, opacity: isDark ? 0 : 1 }}
              transition={{ duration: reduced ? 0 : DURATION.data, ease: EASE.out }}
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="M16 5.5v-4" />
              <path d="M16 30.5v-4" />
              <path d="M1.5 16h4" />
              <path d="M26.5 16h4" />
              <path d="m23.4 8.6 2.8-2.8" />
              <path d="m5.7 26.3 2.9-2.9" />
              <path d="m5.8 5.8 2.8 2.8" />
              <path d="m23.4 23.4 2.9 2.9" />
            </motion.g>
          </g>
        </svg>
      </span>

      {/* an explicit preference (not 'system') is marked with a hairline dash */}
      {pref !== 'system' && (
        <span
          aria-hidden="true"
          className="absolute bottom-1 left-1/2 h-[2px] w-[9px] -translate-x-1/2 rounded-full bg-accent"
        />
      )}
    </motion.button>
  );
}
