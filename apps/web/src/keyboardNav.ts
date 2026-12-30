import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

const TEXT_INPUT_TYPES = new Set([
  '', 'text', 'search', 'url', 'tel', 'email', 'password', 'number', 'range', 'radio',
  'date', 'time', 'datetime-local', 'month', 'week',
]);

/**
 * True when the focused element is a text-editing or native-arrow control
 * (textarea, text/range/radio input, select, audio/video, contenteditable)
 * whose arrow keys must not be intercepted for focus navigation.
 */
export function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'AUDIO' || tag === 'VIDEO') return true;
  if (tag === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

const NAVIGABLE_SELECTOR = [
  'button:not(:disabled)',
  '[role="button"]:not([aria-disabled="true"])',
  '[role="tab"]:not([aria-disabled="true"])',
  '[role="radio"]:not([aria-disabled="true"])',
  '[role="option"]:not([aria-disabled="true"])',
  'input[type="radio"]:not(:disabled)',
  'input[type="checkbox"]:not(:disabled)',
].join(', ');

export function stepIndex(current: number, count: number, delta: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0) return delta === 1 ? 0 : count - 1;
  return (current + delta + count) % count;
}

/**
 * Shared arrow-key + Enter focus navigation for toolbars and modals.
 * - ArrowRight / ArrowDown: move focus to the next visible interactive item.
 * - ArrowLeft / ArrowUp: move focus to the previous visible interactive item.
 * - Enter: activates non-button interactive items (tabs, radios, options, checkboxes);
 *   native <button> elements already activate on Enter.
 * - Never intercepts events when modifiers are held, defaultPrevented is already set,
 *   or focus is inside a text input / textarea / select.
 */
export function handleContainerArrowNav(
  e: ReactKeyboardEvent<HTMLElement>,
  opts?: { horizontalOnly?: boolean },
): void {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (!target || isTextEditingTarget(target)) return;

  const key = e.key;
  if (key === 'Enter') {
    const interactive = target.closest<HTMLElement>(NAVIGABLE_SELECTOR);
    if (interactive && interactive.tagName !== 'BUTTON' && interactive.tagName !== 'A') {
      e.preventDefault();
      interactive.click();
    }
    return;
  }

  const isNext = key === 'ArrowRight' || (!opts?.horizontalOnly && key === 'ArrowDown');
  const isPrev = key === 'ArrowLeft' || (!opts?.horizontalOnly && key === 'ArrowUp');
  if (!isNext && !isPrev) return;

  const container = e.currentTarget;
  const items = Array.from(container.querySelectorAll<HTMLElement>(NAVIGABLE_SELECTOR))
    .filter((el) => el.offsetParent !== null && el.tabIndex >= 0);
  if (items.length < 2) return;

  const current = target.closest<HTMLElement>(NAVIGABLE_SELECTOR);
  const idx = current ? items.indexOf(current) : -1;
  if (idx === -1 && target !== container) return;

  e.preventDefault();
  const nextEl = items[stepIndex(idx, items.length, isNext ? 1 : -1)];
  if (nextEl) {
    nextEl.focus();
    nextEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

/**
 * Global fallback for any `.modal-overlay` dialog (including custom option
 * modals that don't wrap `<Modal>`). Runs in bubble phase so component-level
 * handlers that call `e.preventDefault()` always take precedence.
 */
export function handleTopModalArrowNav(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (isTextEditingTarget(target)) return;

  const overlays = document.querySelectorAll<HTMLElement>('.modal-overlay');
  if (overlays.length === 0) return;
  const topOverlay = overlays[overlays.length - 1];

  const key = e.key;
  if (key === 'Enter') {
    if (target && topOverlay.contains(target)) {
      const interactive = target.closest<HTMLElement>(NAVIGABLE_SELECTOR);
      if (interactive && interactive.tagName !== 'BUTTON' && interactive.tagName !== 'A') {
        e.preventDefault();
        interactive.click();
      }
    }
    return;
  }

  const isNext = key === 'ArrowRight' || key === 'ArrowDown';
  const isPrev = key === 'ArrowLeft' || key === 'ArrowUp';
  if (!isNext && !isPrev) return;

  const items = Array.from(topOverlay.querySelectorAll<HTMLElement>(NAVIGABLE_SELECTOR))
    .filter((el) => el.offsetParent !== null && el.tabIndex >= 0 && !el.classList.contains('modal-close-btn'));
  if (items.length === 0) return;

  const current = target && topOverlay.contains(target)
    ? target.closest<HTMLElement>(NAVIGABLE_SELECTOR)
    : null;
  const idx = current ? items.indexOf(current) : -1;

  e.preventDefault();
  const nextEl = items[stepIndex(idx, items.length, isNext ? 1 : -1)];
  if (nextEl) {
    nextEl.focus();
    nextEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}
