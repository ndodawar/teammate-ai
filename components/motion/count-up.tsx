'use client';

import { useEffect, useRef, useState } from 'react';
import { usePrefersReducedMotion } from '@/lib/motion/use-reduced-motion';
import { DURATION } from '@/lib/motion/tokens';

/**
 * T-MATRIX-VISUAL-01 TAHAP 5.4 — a short count-up for a headline number.
 *
 * Two hard rules, because a wrong count-up is worse than none:
 *
 *  1. **The final frame IS the real value.** The tween ends by setting the exact
 *     target, not by landing near it, so rounding drift can never leave a
 *     number one decimal off from the engine's own figure. This is the failure
 *     the ticket warns about ("jangan mengubah angka menjadi nilai ilustratif").
 *  2. **It animates from the previous value, never from zero on first paint of
 *     a settled figure.** On mount the value is already correct and stays
 *     correct; the tween only runs when the value *changes*, so a slider drag
 *     reads as a settle rather than a reset.
 *
 * Under `prefers-reduced-motion` the value is returned immediately and no rAF
 * loop is ever scheduled — the hook renders the truth on the first frame and
 * never re-renders for motion.
 *
 * `decimals` is the display precision only. The engine works in full precision;
 * this function never touches a score, it only formats one.
 */
export function useCountUp(target: number, decimals = 0, durationMs = DURATION.reveal * 1000) {
  const reduced = usePrefersReducedMotion();
  const [display, setDisplay] = useState(target);
  const fromRef = useRef(target);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    // Reduced motion, or a value that did not move: report the truth, no loop.
    if (reduced || fromRef.current === target) {
      fromRef.current = target;
      setDisplay(target);
      return;
    }

    const from = fromRef.current;
    const start = performance.now();
    const factor = 10 ** decimals;

    const step = (now: number) => {
      const elapsed = now - start;
      const t = Math.min(1, elapsed / durationMs);
      /*
       * easeOutCubic: fast start, gentle settle. No overshoot, so the number
       * never briefly reads a value the engine did not produce (an overshoot
       * would show, say, 74% on the way to 73%).
       */
      const eased = 1 - (1 - t) ** 3;
      const next = from + (target - from) * eased;
      // Snap the final frame to the exact target.
      setDisplay(t >= 1 ? target : Math.round(next * factor) / factor);
      if (t < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        fromRef.current = target;
        rafRef.current = null;
      }
    };

    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      // Whatever frame we stop on, the next tween must start from the truth.
      fromRef.current = target;
    };
  }, [target, decimals, durationMs, reduced]);

  return display;
}

/**
 * A number that counts up to its real value on change.
 *
 * Renders a plain span so the text is in the DOM from first paint — a search
 * engine, a screen reader and a reader who never triggers the tween all see the
 * actual figure.
 */
export function CountUp({
  value,
  decimals = 0,
  className,
  suffix,
  testId,
}: {
  value: number;
  decimals?: number;
  className?: string;
  suffix?: string;
  testId?: string;
}) {
  const display = useCountUp(value, decimals);
  return (
    <span className={className} data-numeric data-testid={testId}>
      {display.toFixed(decimals)}
      {suffix}
    </span>
  );
}
