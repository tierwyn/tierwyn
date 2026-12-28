import { useState, type ReactNode } from 'react';
import { ASSISTANT_TRIFECTA_CONFIRM } from '@tierwyn/shared';
import { Modal } from './Modal.js';

/** Typed confirm, by default for giving an Assistant with a way out a readable project.
 *  No <form>: this renders inside other forms, and portal submits still bubble in React. */
export function TrifectaConfirm({
  projectName,
  phrase = ASSISTANT_TRIFECTA_CONFIRM,
  title = 'Allow web access with readable projects?',
  body,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: {
  projectName?: string;
  phrase?: string;
  title?: string;
  body?: ReactNode;
  busy?: boolean;
  error?: string | null;
  onConfirm: (phrase: string) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState('');
  const ok = !busy && input.trim() === phrase;
  return (
    <Modal title={title} onClose={() => { if (!busy) onCancel(); }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
          {body ?? `Granting read access to ${projectName} while this Assistant can reach the web lets a prompt-injected session exfiltrate project files over HTTP/HTTPS.`}
        </p>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
          Type <code>{phrase}</code> to confirm.
        </p>
        <input
          type="text"
          className="modal-input"
          placeholder={phrase}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (ok) onConfirm(phrase);
          }}
          autoFocus
        />
        {error && <p className="field-error" style={{ margin: 0 }}>{error}</p>}
        <div className="modal-footer">
          <button type="button" className="modal-btn" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="button" className="modal-btn danger" disabled={!ok} onClick={() => onConfirm(phrase)}>
            {busy ? 'Saving…' : 'Confirm'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
