import { useState } from 'react';
import { ASSISTANT_TRIFECTA_CONFIRM } from '@tierwyn/shared';
import { Modal } from './Modal.js';

/** Typed confirm for giving an internet-enabled Assistant a readable project.
 *  No <form>: this renders inside other forms, and portal submits still bubble in React. */
export function TrifectaConfirm({
  projectName,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: {
  projectName: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: (phrase: string) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState('');
  const ok = !busy && input.trim() === ASSISTANT_TRIFECTA_CONFIRM;
  return (
    <Modal title="Allow public internet with readable projects?" onClose={() => { if (!busy) onCancel(); }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
          Granting read access to {projectName} while Public internet is enabled lets a prompt-injected session exfiltrate project files over HTTP/HTTPS.
        </p>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
          Type <code>{ASSISTANT_TRIFECTA_CONFIRM}</code> to confirm.
        </p>
        <input
          type="text"
          className="modal-input"
          placeholder={ASSISTANT_TRIFECTA_CONFIRM}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (ok) onConfirm(ASSISTANT_TRIFECTA_CONFIRM);
          }}
          autoFocus
        />
        {error && <p className="field-error" style={{ margin: 0 }}>{error}</p>}
        <div className="modal-footer">
          <button type="button" className="modal-btn" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="button" className="modal-btn danger" disabled={!ok} onClick={() => onConfirm(ASSISTANT_TRIFECTA_CONFIRM)}>
            {busy ? 'Saving…' : 'Confirm'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
