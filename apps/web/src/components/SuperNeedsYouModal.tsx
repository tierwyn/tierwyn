import { useState, useEffect, useMemo } from 'react';
import type { NeedsYouItem, SuperCardDto, Project, AgentProfile } from '@tierwyn/shared';
import { Modal } from './Modal.js';
import { groupNeedsYou, isNeedsYouDismissable } from '../superNeedsYou.js';
import { listSuperCards, ackWorkRequest, dismissNeedsYou } from '../api.js';
import { SuperCardView } from './SuperCardView.js';
import { SuperPlanView } from './SuperPlanView.js';

const hasCard = (i: NeedsYouItem) => i.kind === 'pending_card' || i.kind === 'paused_plan';

export interface SuperNeedsYouSection {
  superId: string;
  superName: string;
  items: NeedsYouItem[];
}

interface Props {
  sections: SuperNeedsYouSection[];
  loading?: boolean;
  projects?: Project[];
  profiles?: AgentProfile[];
  onRefresh?: () => void;
  onClose: () => void;
  onJump: (conversationId: string) => void;
}

export function SuperNeedsYouModal({
  sections,
  loading = false,
  projects = [],
  profiles = [],
  onRefresh,
  onClose,
  onJump,
}: Props) {
  const [cardsById, setCardsById] = useState<Record<string, SuperCardDto>>({});
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);

  const totalCount = useMemo(
    () => sections.reduce((sum, s) => sum + s.items.length, 0),
    [sections],
  );
  const nonEmptySections = useMemo(
    () => sections.filter((s) => s.items.length > 0),
    [sections],
  );
  const showSuperHeaders = sections.length > 1;

  const pendingSuperIdsKey = useMemo(
    () =>
      sections
        .filter((s) => s.items.some(hasCard))
        .map((s) => `${s.superId}:${s.items.filter(hasCard).length}`)
        .join(','),
    [sections],
  );

  useEffect(() => {
    const superIdsWithCards = sections
      .filter((s) => s.items.some(hasCard))
      .map((s) => s.superId);
    if (superIdsWithCards.length === 0) {
      setCardsById({});
      return;
    }
    const ac = new AbortController();
    Promise.all(
      superIdsWithCards.map((sid) =>
        listSuperCards({ superId: sid }, ac.signal)
          .then((res) => res.cards)
          .catch(() => [] as SuperCardDto[]),
      ),
    )
      .then((lists) => {
        if (ac.signal.aborted) return;
        const map: Record<string, SuperCardDto> = {};
        for (const list of lists) {
          for (const c of list) map[c.id] = c;
        }
        setCardsById(map);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [pendingSuperIdsKey, sections]);

  async function handleAck(superId: string, workRequestId: string, action: 'deliver' | 'dismiss') {
    setAckingId(workRequestId);
    try {
      await ackWorkRequest(workRequestId, action, superId);
      onRefresh?.();
    } finally {
      setAckingId(null);
    }
  }

  async function handleDismiss(superId: string, item: NeedsYouItem) {
    const key = `${superId}:${item.kind}:${item.refId}`;
    setDismissingKey(key);
    try {
      await dismissNeedsYou(item.kind, item.refId, superId);
      onRefresh?.();
    } finally {
      setDismissingKey(null);
    }
  }

  const modalTitleText = sections.length === 1
    ? `${sections[0].superName} · Needs you`
    : 'Coordinators · Needs you';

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
          {totalCount > 0 && (
            <span className="super-needs-you-modal-count" aria-hidden="true">
              {totalCount}
            </span>
          )}
        </span>
      }
    >
      <div className="super-needs-you-modal">
        {loading && totalCount === 0 ? (
          <div className="super-needs-you-empty">Loading…</div>
        ) : nonEmptySections.length === 0 ? (
          <div className="super-needs-you-empty">Nothing needs your attention right now.</div>
        ) : (
          nonEmptySections.map((sec) => {
            const groups = groupNeedsYou(sec.items);
            return (
              <div key={sec.superId} className="super-needs-you-super-section">
                {showSuperHeaders && (
                  <h2 className="super-needs-you-super-heading">
                    {sec.superName}
                    <span className="super-needs-you-super-count">{sec.items.length}</span>
                  </h2>
                )}
                {groups.map((group) => (
                  <section key={`${sec.superId}:${group.kind}`} className="super-needs-you-group">
                    <h3 className="super-needs-you-heading">{group.heading}</h3>
                    <ul className="super-needs-you-list">
                      {group.items.map((item) => {
                        const card = hasCard(item) ? cardsById[item.refId] : undefined;
                        const dismissKey = `${sec.superId}:${item.kind}:${item.refId}`;
                        return (
                          <li key={`${item.kind}:${item.refId}`} className="super-needs-you-item">
                            <div className="super-needs-you-item-row">
                              <span className="super-needs-you-title">
                                <span className="super-needs-you-action">{item.action}</span>
                                {item.title}
                                {item.detail && (
                                  <span className="super-needs-you-detail">{item.detail}</span>
                                )}
                              </span>
                              <div className="super-needs-you-actions">
                                {item.kind === 'settled_while_disabled' && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={ackingId === item.refId}
                                      className="super-needs-you-action-btn super-needs-you-action-btn--primary"
                                      onClick={() => handleAck(sec.superId, item.refId, 'deliver')}
                                    >
                                      Deliver to Coordinator
                                    </button>
                                    <button
                                      type="button"
                                      disabled={ackingId === item.refId}
                                      className="super-needs-you-action-btn"
                                      onClick={() => handleAck(sec.superId, item.refId, 'dismiss')}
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
                                    disabled={dismissingKey === dismissKey}
                                    className="super-needs-you-action-btn"
                                    onClick={() => handleDismiss(sec.superId, item)}
                                  >
                                    Dismiss
                                  </button>
                                )}
                              </div>
                            </div>
                            {card && (
                              <div className="super-needs-you-card-wrap">
                                {card.status === 'approved' ? (
                                  <SuperPlanView
                                    card={card}
                                    projects={projects}
                                    onSelectConversation={onJump}
                                    onChanged={onRefresh}
                                  />
                                ) : (
                                  <SuperCardView
                                    card={card}
                                    projects={projects}
                                    profiles={profiles}
                                    onSelectConversation={onJump}
                                    onSettled={onRefresh}
                                  />
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            );
          })
        )}
      </div>
    </Modal>
  );
}
