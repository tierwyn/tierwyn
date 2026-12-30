import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { handleContainerArrowNav } from '../keyboardNav.js';

// Mount-ordered stack: Escape closes only the topmost open Modal, so a stacked
// modal (e.g. timeline over stats) returns to its opener instead of closing both.
const escStack: object[] = [];

interface Props {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** Extra class(es) on `.modal-content` (e.g. size variants). */
  className?: string;
  /** Optional extra class(es) on `.modal-overlay` (e.g. stacking z-index). */
  overlayClassName?: string;
  /** Optional actions rendered in header before the close button. */
  headerActions?: ReactNode;
  /** Optional sub-header rendered between header and body (pinned, non-scrolling). */
  subHeader?: ReactNode;
  /** Optional footer rendered outside modal-body pinned at the bottom. */
  footer?: ReactNode;
  /** Optional accessible name on the dialog. */
  ariaLabel?: string;
}

export function Modal({ title, onClose, children, className, overlayClassName, headerActions, subHeader, footer, ariaLabel }: Props) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      const el = contentRef.current;
      if (!el || el.contains(document.activeElement)) return;
      const first = el.querySelector<HTMLElement>(
        'input:not(:disabled), textarea:not(:disabled), select:not(:disabled), button:not(:disabled):not(.modal-close-btn), [role="tab"], [role="radio"], [role="option"]',
      );
      first?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      if (opener && opener.isConnected) {
        requestAnimationFrame(() => opener.focus());
      }
    };
  }, []);
  useEffect(() => {
    const token = {};
    escStack.push(token);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && escStack[escStack.length - 1] === token) onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      escStack.splice(escStack.indexOf(token), 1);
    };
  }, []);

  return createPortal(
    <div
      className={['modal-overlay', 'modal-overlay--top', overlayClassName].filter(Boolean).join(' ')}
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        ref={contentRef}
        className={['modal-content', className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => handleContainerArrowNav(e)}
      >
        <div className="modal-header modal-header--with-close">
          <span>{title}</span>
          <div className="modal-header-actions">
            {headerActions}
            <button type="button" className="icon-btn modal-close-btn" onClick={onClose} title="Close" aria-label="Close modal">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>
        {subHeader}
        <div className="modal-body">
          {children}
        </div>
        {footer}
      </div>
    </div>,
    document.body
  );
}
