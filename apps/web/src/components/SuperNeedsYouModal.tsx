import { useState, useEffect } from 'react';
import type { NeedsYouItem, SuperCardDto, Project, AgentProfile } from '@tierwyn/shared';
import { Modal } from './Modal.js';
import { groupNeedsYou, isNeedsYouDismissable } from '../superNeedsYou.js';
import { listSuperCards, ackWorkRequest, dismissNeedsYou } from '../api.js';
import { SuperCardView } from './SuperCardView.js';

interface Props {
  superName: string;
  items: NeedsYouItem[];
  loading?: boolean;
  projects?: Project[];
  profiles?: AgentProfile[];
  onRefresh?: () => void;
  onClose: () => void;
  onJump: (conversationId: string) => void;
}

export function SuperNeedsYouModal({
  superName,
  items,
  loading = false,
  projects = [],
  profiles = [],
  onRefresh,
  onClose,
  onJump,
}: Props) {
  const groups = groupNeedsYou(items);
  const [cardsById, setCardsById] = useState<Record<string, SuperCardDto>>({});
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);

  const hasPendingCards = items.some((i) => i.kind === 'pending_card');

  useEffect(() => {
    if (!hasPendingCards) {
      setCardsById({});
      return;
    }
    const ac = new AbortController();
    listSuperCards({ status: 'proposed' }, ac.signal)
      .then((res) => {
        const map: Record<string, SuperCardDto> = {};
        for (const c of res.cards) map[c.id] = c;
        setCardsById(map);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [hasPendingCards, items]);

  async function handleAck(workRequestId: string, action: 'deliver' | 'dismiss') {
    setAckingId(workRequestId);
    try {
      await ackWorkRequest(workRequestId, action);
      onRefresh?.();
    } finally {
      setAckingId(null);
    }
  }

  async function handleDismiss(item: NeedsYouItem) {
    const key = `${item.kind}:${item.refId}`;
    setDismissingKey(key);
    try {
      await dismissNeedsYou(item.kind, item.refId);
      onRefresh?.();
    } finally {
      setDismissingKey(null);
    }
  }

  const modalTitleText = `${superName} · Needs you`;

  return (
    <Modal
      onClose={onClose}
      className="super-needs-you-dialog"
      overlayClassName="super-needs-you-overlay"
      ariaLabel={modalTitleText}
      title={
        <span className="super-needs-you-modal-title">
          <span className="super-needs-you-modal-dot" aria-hidden="true" />
          <span className="super-needs-you-modal-title-text">{modalTitleText}</span>
          {items.length > 0 && (
            <span className="super-needs-you-modal-count" aria-hidden="true">
              {items.length}
            </span>
          )}
        </span>
      }
    >
      <div className="super-needs-you-modal">
        {loading && items.length === 0 ? (
          <div className="super-needs-you-empty">Loading…</div>
        ) : groups.length === 0 ? (
          <div className="super-needs-you-empty">Nothing needs your attention right now.</div>
        ) : (
          groups.map((group) => (
            <section key={group.kind} className="super-needs-you-group">
              <h3 className="super-needs-you-heading">{group.heading}</h3>
              <ul className="super-needs-you-list">
                {group.items.map((item) => {
                  const card = item.kind === 'pending_card' ? cardsById[item.refId] : undefined;
                  return (
                    <li key={`${item.kind}:${item.refId}`} className="super-needs-you-item">
                      <div className="super-needs-you-item-row">
                        <span className="super-needs-you-title">{item.title}</span>
                        <div className="super-needs-you-actions">
                          {item.kind === 'settled_while_disabled' && (
                            <>
                              <button
                                type="button"
                                disabled={ackingId === item.refId}
                                className="super-needs-you-action-btn super-needs-you-action-btn--primary"
                                onClick={() => handleAck(item.refId, 'deliver')}
                              >
                                Deliver to Super
                              </button>
                              <button
                                type="button"
                                disabled={ackingId === item.refId}
                                className="super-needs-you-action-btn"
                                onClick={() => handleAck(item.refId, 'dismiss')}
                              >
                                Dismiss
                              </button>
                            </>
                          )}
                          {item.conversationId && (
                            <button
                              type="button"
                              className="super-needs-you-action-btn super-needs-you-action-btn--primary super-needs-you-jump"
                              onClick={() => onJump(item.conversationId!)}
                            >
                              Open
                            </button>
                          )}
                          {isNeedsYouDismissable(item.kind) && (
                            <button
                              type="button"
                              disabled={dismissingKey === `${item.kind}:${item.refId}`}
                              className="super-needs-you-action-btn"
                              onClick={() => handleDismiss(item)}
                            >
                              Dismiss
                            </button>
                          )}
                        </div>
                      </div>
                      {card && (
                        <div className="super-needs-you-card-wrap">
                          <SuperCardView
                            card={card}
                            projects={projects}
                            profiles={profiles}
                            onSelectConversation={onJump}
                            onSettled={onRefresh}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>
    </Modal>
  );
}
