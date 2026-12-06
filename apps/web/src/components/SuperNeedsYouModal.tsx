import type { NeedsYouItem } from '@tierwyn/shared';
import { Modal } from './Modal.js';
import { groupNeedsYou } from '../superNeedsYou.js';

interface Props {
  superName: string;
  items: NeedsYouItem[];
  loading?: boolean;
  onClose: () => void;
  onJump: (conversationId: string) => void;
}

export function SuperNeedsYouModal({
  superName,
  items,
  loading = false,
  onClose,
  onJump,
}: Props) {
  const groups = groupNeedsYou(items);

  return (
    <Modal onClose={onClose} title={`${superName} · Needs you`}>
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
                {group.items.map((item) => (
                  <li key={`${item.kind}:${item.refId}`} className="super-needs-you-item">
                    <span className="super-needs-you-title">{item.title}</span>
                    {item.conversationId && (
                      <button
                        type="button"
                        className="btn-link super-needs-you-jump"
                        onClick={() => onJump(item.conversationId!)}
                      >
                        Open
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </Modal>
  );
}
