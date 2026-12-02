'use client';

import { useEffect, useRef } from 'react';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';

const CHARS = 'X#7%A?K9MSRCP0123456789';

/** Whitespace and punctuation never scramble, so the line shape never jumps. */
function isScrambleable(char: string): boolean {
  return char !== ' ' && char !== ',' && char !== '.' && char !== '%';
}

function scrambleOf(): string {
  return CHARS[Math.floor(Math.random() * CHARS.length)];
}

export function TextScramble({
  text,
  className,
  as: Tag = 'span',
  duration = 900,
  delay = 0,
}: {
  text: string;
  className?: string;
  as?: React.ElementType;
  duration?: number;
  delay?: number;
}) {
  const reduced = usePrefersReducedMotion();
  const ref = useRef<HTMLElement | null>(null);

  /**
   * Why this writes to `textContent` instead of holding the visible string in
   * `useState`:
   *
   *  - Prerender safety. The server and the first client render both paint the
   *    real `text`, so the two agree and nothing hydrates differently. Random
   *    characters are only ever produced inside the effect, after mount.
   *  - Phase A. `Math.random()` in a `useState` initialiser is what Next.js
   *    16.4.6 rejected on `/` as "the unstable value Math.random() in a Client
   *    Component". Nothing random runs during render any more.
   *  - Phase B. Committing a re-render per frame would be 30+ renders × every
   *    instance on the page and is flagged by `react-hooks/set-state-in-effect`.
   *    The visible glyphs are a pure presentation concern; the React tree keeps
   *    the real `text` the entire time, so no layout or a11y state can drift.
   *
   * The trigger is the component lifecycle only — no IntersectionObserver, no
   * scroll listener, no hover. The cycle starts on mount and the effect's
   * cleanup tears the timers down, so a remount (landing page re-entered via
   * link or Back/Forward) always starts exactly one fresh cycle.
   */
  useEffect(() => {
    const node = ref.current;
    if (!node) return;

    // Reduced motion keeps the final text; no scramble frames are ever painted.
    if (reduced || typeof window === 'undefined') {
      node.textContent = text;
      return;
    }

    const chars = text.split('');
    let interval: number | undefined;

    const timeout = window.setTimeout(() => {
      let iteration = 0;
      const totalIterations = Math.max(30, chars.length * 4);
      const frameMs = duration / totalIterations;

      // Frame zero is already scrambled, so the effect is visible immediately.
      node.textContent = chars
        .map((char) => (isScrambleable(char) ? scrambleOf() : char))
        .join('');

      interval = window.setInterval(() => {
        // Left-to-right decode: resolved characters stay put, the rest churn.
        node.textContent = chars
          .map((char, index) => {
            if (!isScrambleable(char)) return char;
            return index < iteration ? char : scrambleOf();
          })
          .join('');

        iteration += 1;

        if (iteration > totalIterations) {
          window.clearInterval(interval);
          node.textContent = text;
        }
      }, frameMs);
    }, delay);

    return () => {
      window.clearTimeout(timeout);
      if (interval !== undefined) window.clearInterval(interval);
      // Never leave a half-decoded frame behind if we unmount mid-cycle.
      node.textContent = text;
    };
  }, [text, duration, delay, reduced]);

  return (
    <Tag
      ref={ref}
      className={className}
      // Screen readers get the real value; the scrambled frames are decorative.
      aria-label={text}
    >
      {text}
    </Tag>
  );
}
