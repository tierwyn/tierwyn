import React from 'react';
import { MODEL_FALLBACKS_MAX } from '@tierwyn/shared';

export interface FallbackListProps<T> {
  items: readonly T[];
  onChange: (items: T[]) => void;
  newItem: () => T;
  renderItem: (item: T, i: number, replace: (next: T) => void) => React.ReactNode;
  problem?: (item: T, i: number) => string | null;
  hint?: string;
  disabled?: boolean;
}

export function FallbackList<T>({
  items,
  onChange,
  newItem,
  renderItem,
  problem,
  hint,
  disabled,
}: FallbackListProps<T>) {
  const atCap = items.length >= MODEL_FALLBACKS_MAX;
  const replace = (i: number, next: T) => {
    const out = items.slice();
    out[i] = next;
    onChange(out);
  };
  const move = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= items.length) return;
    const out = items.slice();
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
    onChange(out);
  };
  const remove = (i: number) => {
    onChange(items.filter((_, idx) => idx !== i));
  };

  return (
    <div className="fallback-list">
      {items.length > 0 && hint && <span className="modal-hint" style={{ display: 'block' }}>{hint}</span>}
      {items.map((item, i) => {
        const issue = problem?.(item, i);
        return (
          <div key={i} className="fallback-row">
            <div className="fallback-row-head">
              <span className="fallback-row-index">{i + 1}</span>
              {issue && (
                <span className="voice-warning-chip" style={{ padding: '2px 8px', fontSize: 11 }}>
                  {issue}
                </span>
              )}
              <div className="fallback-row-actions">
                <button
                  type="button"
                  className="modal-btn template-role-reorder"
                  onClick={() => move(i, -1)}
                  disabled={disabled || i === 0}
                  aria-label={`Move fallback ${i + 1} up`}
                  title="Move up"
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="modal-btn template-role-reorder"
                  onClick={() => move(i, 1)}
                  disabled={disabled || i === items.length - 1}
                  aria-label={`Move fallback ${i + 1} down`}
                  title="Move down"
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="modal-btn template-role-remove"
                  onClick={() => remove(i)}
                  disabled={disabled}
                  aria-label={`Remove fallback ${i + 1}`}
                  title="Remove fallback"
                >
                  ✕
                </button>
              </div>
            </div>
            <div className="fallback-row-body">
              {renderItem(item, i, (next) => replace(i, next))}
            </div>
          </div>
        );
      })}
      <button
        type="button"
        className="modal-btn"
        disabled={disabled || atCap}
        onClick={() => onChange([...items, newItem()])}
      >
        Add fallback
      </button>
    </div>
  );
}
