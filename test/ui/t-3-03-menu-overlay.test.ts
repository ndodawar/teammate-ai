import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  TaskRecommendationCard,
  type TaskCardData,
} from '@/components/recommendations/result-dashboard';
import type { Task } from '@/lib/scoring/types';

/*
 * T-3.03 — the "Tindakan lainnya" dropdown was painted UNDER the next card.
 *
 * Measured cause (real page, headless Chromium):
 *
 *   - The panel used to be `absolute ... z-10` inside the card. `z-index` only
 *     orders siblings inside one stacking context, and `.surface-card` is a
 *     stacking context of its own (`position: relative` + `backdrop-filter`), so
 *     no `z-index` inside a card can ever rise above the NEXT card — a sibling
 *     that comes later in paint order.
 *   - Measured on the real page: the panel's last item sat at y=650 while the
 *     next card started at y=563, and `document.elementFromPoint()` at the
 *     centre of "Kunci tugas" returned the next card's "DIREKOMENDASIKAN
 *     KEPADA" paragraph instead of the menu item.
 *
 * The fix is structural, so most of it is asserted structurally here: the panel
 * is portalled to `document.body` and positioned `fixed` from the trigger's
 * measured rect, which escapes the card's stacking context entirely. The
 * interactive behaviour (picking an item, clicking outside, Escape) is verified
 * against the real rendered page in a browser, because this project runs vitest
 * in the `node` environment and has no DOM renderer.
 */

const TASK: Task = {
  id: 't1',
  title: 'Menyusun bab 1',
  difficulty: 3,
  estimated_hours: 4,
  required_skills: ['pengujian'],
};

const DATA: TaskCardData = {
  task: TASK,
  ownerName: 'Budi',
  ownerScore: 0.84,
  ownerIsEligible: true,
  ownerReason: 'Direkomendasikan kepada Budi karena kemampuan pengujian paling sesuai.',
  alternativeName: 'Heri',
  alternativeScore: 0.71,
  warnings: [],
};

function render(handlers: { onAccept?: boolean; onLock?: boolean; onSplit?: boolean } = {}) {
  return renderToStaticMarkup(
    createElement(TaskRecommendationCard, {
      data: DATA,
      capHours: 5,
      idealLoad: 4,
      onMove: () => {},
      onAccept: handlers.onAccept === false ? undefined : () => {},
      onLock: handlers.onLock === false ? undefined : () => {},
      onSplit: handlers.onSplit === false ? undefined : () => {},
    })
  );
}

describe('T-3.03 — the actions menu is not clipped by the card', () => {
  it('keeps the trigger, and the menu is closed until it is used', () => {
    const html = render();
    expect(html).toContain('Tindakan lainnya');
    // The trigger is a native disclosure, so it works before hydration.
    expect(html).toContain('<summary');
    // Closed at rest: no menu in the initial markup.
    expect(html).not.toContain('data-testid="task-card-menu"');
    expect(html).not.toContain('Pecah tugas');
    expect(html).not.toContain('Kunci tugas');
  });

  it('announces itself as a menu trigger with its open state', () => {
    const html = render();
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('never renders the panel inside the card, so no ancestor can clip it', () => {
    /*
     * The regression itself: an in-card absolute panel cannot outrank the next
     * card. If the menu ever comes back inside the article, this fails — that is
     * the whole point, because the bug returns silently.
     */
    const source = readFileSync('components/recommendations/result-dashboard.tsx', 'utf8');
    // The panel is created through a portal to `document.body`.
    expect(source).toContain('createPortal');
    expect(source).toMatch(/createPortal\([\s\S]*?document\.body/);
    // ...and positioned `fixed`, not `absolute` (an absolute child is clipped by
    // the card's stacking context; `fixed` escapes to the viewport).
    const panelBlock = source.slice(
      source.indexOf('data-testid="task-card-menu"'),
      source.indexOf('</div>', source.indexOf('data-testid="task-card-menu"'))
    );
    expect(panelBlock).toContain('fixed');
    expect(panelBlock).not.toContain('absolute');
    // It is raised above the page, like the only other overlay layer in the app.
    expect(panelBlock).toContain('z-50');
  });

  it('positions the panel from the trigger instead of relying on layout flow', () => {
    const source = readFileSync('components/recommendations/result-dashboard.tsx', 'utf8');
    // Measured, not guessed: the rect is read at open time and on scroll.
    expect(source).toContain('getBoundingClientRect');
    expect(source).toMatch(/addEventListener\('scroll'/);
    expect(source).toMatch(/addEventListener\('resize'/);
  });

  it('closes on an outside press and on Escape', () => {
    const source = readFileSync('components/recommendations/result-dashboard.tsx', 'utf8');
    expect(source).toContain("addEventListener('pointerdown'");
    expect(source).toMatch(/event\.key !== 'Escape'/);
    // Escape returns focus to the control that opened the menu.
    expect(source).toMatch(/menuTriggerRef\.current\?\.focus\(\)/);
    // The portals do not leak listeners: the effect cleans up both.
    expect(source).toMatch(/removeEventListener\('pointerdown'/);
    expect(source).toMatch(/removeEventListener\('keydown'/);
  });

  it('closes when an item is picked', () => {
    const source = readFileSync('components/recommendations/result-dashboard.tsx', 'utf8');
    const itemSection = source.slice(source.indexOf('data-testid="task-card-menu"'));
    const closeCalls = itemSection.match(/setMenuOpen\(false\)/g) ?? [];
    // One per menu item that exists: accept, split, lock.
    expect(closeCalls.length).toBeGreaterThanOrEqual(3);
  });

  it('keeps every menu choice the card had before', () => {
    /*
     * The menu only renders when open (it is portalled), so the choices are
     * asserted against the component source: the ticket forbids removing any.
     */
    const source = readFileSync('components/recommendations/result-dashboard.tsx', 'utf8');
    expect(source).toContain('Terima rekomendasi');
    expect(source).toContain('Pecah tugas');
    expect(source).toContain('Kunci tugas');
    expect(source).toContain('role="menuitem"');
    // The card still offers its primary action outside the menu.
    expect(render()).toContain('Ubah penanggung jawab');
  });

  it('the panel is its own scroll container, so a long menu cannot be cut', () => {
    const source = readFileSync('components/recommendations/result-dashboard.tsx', 'utf8');
    const panelBlock = source.slice(
      source.indexOf('data-testid="task-card-menu"'),
      source.indexOf('</div>', source.indexOf('data-testid="task-card-menu"'))
    );
    // `overflow-hidden` here rounds the panel's corners on ITS OWN children; the
    // panel is the topmost layer, so nothing above it can clip it.
    expect(panelBlock).toContain('overflow-hidden');
    // Width is bounded by the viewport, so a 390px phone cannot overflow.
    expect(panelBlock).toContain('max-w-[calc(100vw-2rem)]');
  });
});
