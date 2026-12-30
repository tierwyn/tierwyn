import { useState, useCallback, type ReactNode } from 'react';
import { ConvOverflowMenu, type OverflowPos } from './ConvOverflowMenu.js';

export interface AgentInboxRowMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

export interface AgentInboxRow {
  id: string;
  name: string;
  conversationId: string | null;
  selected: boolean;
  dot: 'live' | 'waiting' | 'error' | 'idle';
  dotClass: string;
  dotTitle: string;
  badge?: string | null;
  badgeTone?: 'error' | 'muted' | 'ok' | null;
  needsYouCount?: number;
  needsYouPill?: string | null;
  subtitle?: string | null;
  rowTitle: string;
  dataAttrs?: Record<string, string>;
  menuItems: AgentInboxRowMenuItem[];
  onClick: () => void;
  onMenuAction: (itemId: string) => void;
}

export interface AgentInboxGroupProps {
  title: string;
  headerTitle?: string;
  storageKey: string;
  addLabel: string;
  emptyText: string;
  groupClassName?: string;
  headerBadge?: { label: string; tone: 'error' | 'muted' | 'ok'; title?: string } | null;
  overflowPrefix: string;
  rows: AgentInboxRow[];
  onAdd: () => void;
  /** Rendered inside the collapsible list, after the rows. */
  trailing?: ReactNode;
  /** Force the group open (e.g. while a search filter is active). */
  forceExpanded?: boolean;
  children?: ReactNode;
}

function readCollapsed(storageKey: string): boolean {
  try {
    return localStorage.getItem(storageKey) === 'true';
  } catch {
    return false;
  }
}

export function AgentInboxGroup({
  title,
  headerTitle,
  storageKey,
  addLabel,
  emptyText,
  groupClassName,
  headerBadge,
  overflowPrefix,
  rows,
  onAdd,
  trailing,
  forceExpanded = false,
  children,
}: AgentInboxGroupProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => readCollapsed(storageKey));
  const isCollapsed = forceExpanded ? false : collapsed;
  const [overflowPos, setOverflowPos] = useState<OverflowPos | null>(null);

  const toggleCollapse = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(storageKey, String(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, [storageKey]);

  const toggleOverflow = useCallback((id: string, btn: HTMLElement) => {
    setOverflowPos((prev) => {
      if (prev?.id === id) return null;
      const r = btn.getBoundingClientRect();
      return {
        id,
        triggerRect: {
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height,
        },
      };
    });
  }, []);

  const closeOverflow = useCallback(() => setOverflowPos(null), []);

  return (
    <div className={`project-group super-agents-group${groupClassName ? ` ${groupClassName}` : ''}`}>
      <div className="project-header super-agents-header">
        <button
          type="button"
          className="project-header-toggle super-agents-header-toggle"
          onClick={toggleCollapse}
          aria-expanded={!isCollapsed}
          title={headerTitle ?? (isCollapsed ? `Expand ${title}` : `Collapse ${title}`)}
        >
          <span
            className={`pinned-group-chevron${isCollapsed ? ' pinned-group-chevron--collapsed' : ''}`}
            aria-hidden="true"
          >
            ▾
          </span>
          <span className="project-name super-agents-header-name">{title}</span>
          {headerBadge && (
            <span
              className={`super-agent-badge super-agent-badge--${headerBadge.tone}`}
              title={headerBadge.title}
            >
              {headerBadge.label}
            </span>
          )}
        </button>
        <div className="project-actions super-agents-actions">
          <button
            type="button"
            className="sidebar-add super-agents-add-btn"
            aria-label={addLabel}
            title={addLabel}
            onClick={(e) => {
              e.stopPropagation();
              onAdd();
            }}
          >
            +
          </button>
        </div>
      </div>

      {!isCollapsed && (
        <div className="conversation-list super-agents-list">
          {rows.length === 0 ? (
            !trailing && <div className="super-agents-empty">{emptyText}</div>
          ) : (
            rows.map((row) => (
              <div
                key={row.id}
                {...(row.dataAttrs ?? {})}
                className={`conversation-row super-agent-row${row.selected ? ' selected' : ''}${row.dot === 'waiting' ? ' conversation-row--waiting' : ''}${row.dot === 'error' ? ' conversation-row--error' : ''}`}
              >
                <button
                  type="button"
                  className={`conversation-item${row.selected ? ' active' : ''}`}
                  title={row.rowTitle}
                  onClick={row.onClick}
                >
                  <span className="conversation-item-line">
                    <span
                      className={row.dotClass}
                      style={{ display: 'inline-block', flexShrink: 0 }}
                      title={row.dotTitle}
                    />
                    <span className="conversation-title-text">{row.name}</span>
                    {row.needsYouPill && (
                      <span
                        className="needs-you-pill super-agent-needs-you-pill"
                        title={`${row.needsYouCount ?? 0} item(s) need you`}
                      >
                        {row.needsYouPill}
                      </span>
                    )}
                    {row.badge && row.badgeTone && (
                      <span className={`super-agent-badge super-agent-badge--${row.badgeTone}`}>
                        {row.badge}
                      </span>
                    )}
                  </span>
                  {row.subtitle && (
                    <span className="conversation-desc super-agent-model-badge">
                      {row.subtitle}
                    </span>
                  )}
                </button>

                <ConvOverflowMenu
                  convId={`${overflowPrefix}:${row.id}`}
                  pos={overflowPos}
                  onToggle={toggleOverflow}
                  onClose={closeOverflow}
                >
                  {row.menuItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`dropdown-item${item.danger ? ' danger' : ''}`}
                      role="menuitem"
                      disabled={item.disabled}
                      title={item.title}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeOverflow();
                        row.onMenuAction(item.id);
                      }}
                    >
                      {item.label}
                    </button>
                  ))}
                </ConvOverflowMenu>
              </div>
            ))
          )}
          {trailing}
        </div>
      )}

      {children}
    </div>
  );
}
