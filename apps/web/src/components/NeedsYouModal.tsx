import { useState, useEffect, useMemo } from 'react';
import type { NeedsYouItem, SuperCardDto, Project, AgentProfile } from '@tierwyn/shared';
import { Modal } from './Modal.js';
import { groupNeedsYou, isNeedsYouDismissable, needsYouSections } from '../needsYou.js';
import { listSuperCards, ackWorkRequest, dismissNeedsYou } from '../api.js';
import { SuperCardView } from './SuperCardView.js';
import { SuperPlanView } from './SuperPlanView.js';

const hasCard = (i: NeedsYouItem) => i.kind === 'pending_card' || i.kind === 'paused_plan';

interface Props {
  items: NeedsYouItem[];
  loading?: boolean;
  projects?: Project[];
  profiles?: AgentProfile[];
  onRefresh?: () => void;
  onClose: () => void;
  onJump: (conversationId: string) => void;
  onReviewSpawns: () => void;
  onOpenJob: (projectId: string, jobId: string) => void;
}

export function NeedsYouModal({
  items,
  loading = false,
  projects = [],
  profiles = [],
  onRefresh,
  onClose,
  onJump,
  onReviewSpawns,
  onOpenJob,
}: Props) {
  const [cardsById, setCardsById] = useState<Record<string, SuperCardDto>>({});
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const sections = useMemo(() => needsYouSections(items), [items]);
  const totalCount = items.length;

  const pendingSuperIdsKey = useMemo(
    () =>
      sections
        .filter((s) => s.superId !== null && s.items.some(hasCard))
        .map((s) => `${s.superId}:${s.items.filter(hasCard).length}`)
        .join(','),
    [sections],
  );

  useEffect(() => {
    const superIdsWithCards = sections
      .filter((s) => s.superId !== null && s.items.some(hasCard))
      .map((s) => s.superId!);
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

  async function handleAck(rowKey: string, superId: string, workRequestId: string, action: 'deliver' | 'dismiss') {
    setAckingId(workRequestId);
    setRowErrors((prev) => {
      if (!(rowKey in prev)) return prev;
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
    try {
      await ackWorkRequest(workRequestId, action, superId);
      onRefresh?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Action failed';
      setRowErrors((prev) => ({ ...prev, [rowKey]: msg }));
    } finally {
      setAckingId(null);
    }
  }

  async function handleDismiss(rowKey: string, item: NeedsYouItem) {
    setDismissingKey(rowKey);
    setRowErrors((prev) => {
      if (!(rowKey in prev)) return prev;
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
    try {
      await dismissNeedsYou(item.kind, item.refId);
      onRefresh?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Dismiss failed';
      setRowErrors((prev) => ({ ...prev, [rowKey]: msg }));
    } finally {
      setDismissingKey(null);
    }
  }

  const modalTitleText = 'Needs you';

  return (
    <Modal
      onClose={onClose}
      className="needs-you-dialog"
      overlayClassName="needs-you-overlay"
      ariaLabel={modalTitleText}
      title={
        <span className="needs-you-modal-title">
          <span className="needs-you-modal-dot" aria-hidden="true" />
          <span className="needs-you-modal-title-text">{modalTitleText}</span>
          {totalCount > 0 && (
            <span className="needs-you-modal-count" aria-hidden="true">
              {totalCount}
            </span>
          )}
        </span>
      }
    >
      <div className="needs-you-modal">
        {loading && totalCount === 0 ? (
          <div className="needs-you-empty">Loading…</div>
        ) : sections.length === 0 ? (
          <div className="needs-you-empty">Nothing needs your attention right now.</div>
        ) : (
          sections.map((sec) => {
            const groups = groupNeedsYou(sec.items);
            return (
              <div key={sec.key} className="needs-you-super-section">
                <h2 className="needs-you-super-heading">
                  {sec.name}
                  <span className="needs-you-super-count">{sec.items.length}</span>
                </h2>
                {groups.map((group) => (
                  <section key={`${sec.key}:${group.kind}`} className="needs-you-group">
                    <h3 className="needs-you-heading">{group.heading}</h3>
                    <ul className="needs-you-list">
                      {group.items.map((item) => {
                        const card = hasCard(item) ? cardsById[item.refId] : undefined;
                        const rowKey = `${sec.key}:${item.kind}:${item.refId}`;
                        const rowError = rowErrors[rowKey];
                        return (
                          <li key={`${item.kind}:${item.refId}`} className="needs-you-item">
                            <div className="needs-you-item-row">
                              <span className="needs-you-title">
                                <span className="needs-you-action">{item.action}</span>
                                {item.title}
                                {item.detail && (
                                  <span className="needs-you-detail">{item.detail}</span>
                                )}
                                {rowError && (
                                  <span className="needs-you-row-error" role="alert">{rowError}</span>
                                )}
                              </span>
                              <div className="needs-you-actions">
                                {item.kind === 'settled_while_disabled' && sec.superId && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={ackingId === item.refId}
                                      className="needs-you-action-btn needs-you-action-btn--primary"
                                      onClick={() => handleAck(rowKey, sec.superId!, item.refId, 'deliver')}
                                    >
                                      Deliver to Coordinator
                                    </button>
                                    <button
                                      type="button"
                                      disabled={ackingId === item.refId}
                                      className="needs-you-action-btn"
                                      onClick={() => handleAck(rowKey, sec.superId!, item.refId, 'dismiss')}
                                    >
                                      Dismiss
                                    </button>
                                  </>
                                )}
                                {item.kind === 'spawn_approval' && (
                                  <button
                                    type="button"
                                    className="needs-you-action-btn needs-you-action-btn--primary"
                                    onClick={onReviewSpawns}
                                  >
                                    Review
                                  </button>
                                )}
                                {item.kind === 'failed_schedule' && item.projectId ? (
                                  <button
                                    type="button"
                                    className="needs-you-action-btn needs-you-action-btn--primary needs-you-jump"
                                    onClick={() => onOpenJob(item.projectId!, item.refId)}
                                  >
                                    Open job
                                  </button>
                                ) : item.conversationId ? (
                                  <button
                                    type="button"
                                    className={`needs-you-action-btn${item.kind === 'spawn_approval' ? '' : ' needs-you-action-btn--primary'} needs-you-jump`}
                                    onClick={() => onJump(item.conversationId!)}
                                  >
                                    Open
                                  </button>
                                ) : null}
                                {isNeedsYouDismissable(item.kind) && (
                                  <button
                                    type="button"
                                    disabled={dismissingKey === rowKey}
                                    className="needs-you-action-btn"
                                    onClick={() => handleDismiss(rowKey, item)}
                                  >
                                    Dismiss
                                  </button>
                                )}
                              </div>
                            </div>
                            {card && (
                              <div className="needs-you-card-wrap">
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
