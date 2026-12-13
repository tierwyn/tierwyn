import { useState, useEffect } from 'react';
import { getConversationSandbox, type ConversationSandboxResponse } from '../api.js';
import { Modal } from './Modal.js';

export type { ConversationSandboxResponse };

export interface SandboxAccessModalProps {
  conversationId: string;
  isIsolated: boolean;
  onClose: () => void;
  onEditInSettings?: () => void;
}

export function SandboxAccessBody({
  data,
  isIsolated,
}: {
  data: ConversationSandboxResponse;
  isIsolated: boolean;
}) {
  const iso = data.isolated;
  if (isIsolated && iso) {
    return (
      <div className="pa-sandbox-body">
        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Files</div>
          <div className="pa-sandbox-list">
            {iso.files.map((f, i) => (
              <div key={`${f.mode}-${f.label}-${i}`}>
                <span className={`pa-sandbox-mode is-${f.mode}`}>
                  {f.mode}
                </span>
                {' · '}
                {f.label}
                {f.path ? ` (${f.path})` : ''}
                {f.maskedCount != null && f.maskedCount > 0 && (
                  <span className="pa-sandbox-muted"> · {f.maskedCount} masked</span>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Network</div>
          <div className="pa-sandbox-list">
            <div>Public internet: {iso.network.public ? 'On (ports 80/443)' : 'Off'}</div>
            <div>
              Local network:{' '}
              {iso.network.private ? `${iso.network.localRules.length} rule(s)` : 'Off'}
            </div>
            {iso.network.localRules.map((r, i) => (
              <div key={i} className="pa-sandbox-indent pa-sandbox-muted">
                • {r.label ? `${r.label}: ` : ''}
                {r.dest} ({r.ports})
              </div>
            ))}
            {iso.network.modelHosts.length > 0 && (
              <div className="pa-sandbox-muted">
                Model hosts: {iso.network.modelHosts.join(', ')}
              </div>
            )}
            {iso.network.alwaysBlocked.length > 0 && (
              <div className="pa-sandbox-muted">
                Always blocked: {iso.network.alwaysBlocked.join(', ')}
              </div>
            )}
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Tools</div>
          <div className="pa-sandbox-list">
            <div>Profile: {iso.tierwyn.profileId}</div>
            <div>
              Plugins:{' '}
              {iso.tierwyn.plugins.length > 0 ? iso.tierwyn.plugins.join(', ') : 'none'}
            </div>
            {iso.tierwyn.webPlugins.length > 0 && (
              <div className="pa-sandbox-warn">
                Web plugins: {iso.tierwyn.webPlugins.join(', ')}
              </div>
            )}
            <div>Memory: {iso.tierwyn.memory ? 'isolated' : 'off'}</div>
            <div>
              Delegation:{' '}
              {iso.tierwyn.delegation
                ? iso.tierwyn.delegation.templateName
                : 'off'}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="pa-sandbox-list">
      <div>
        Sandbox: {data.resolved?.on ? `On (${data.resolved.source ?? 'bwrap'})` : 'Off'}
      </div>
      <div>Network: unrestricted (host network)</div>
    </div>
  );
}

export function SandboxAccessModal({
  conversationId,
  isIsolated,
  onClose,
  onEditInSettings,
}: SandboxAccessModalProps) {
  const [data, setData] = useState<ConversationSandboxResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    getConversationSandbox(conversationId, ac.signal)
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load sandbox access');
        setLoading(false);
      });
    return () => ac.abort();
  }, [conversationId]);

  return (
    <Modal title="Sandbox access" onClose={onClose}>
      <div className="pa-modal-form">
        {loading && <div className="modal-hint">Loading…</div>}
        {error && (
          <div className="pa-error-box">
            {error}
          </div>
        )}

        {!loading && !error && data && (
          <SandboxAccessBody data={data} isIsolated={isIsolated} />
        )}

        <div className="modal-footer">
          {isIsolated && onEditInSettings && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onEditInSettings();
              }}
              className="modal-btn"
            >
              Edit in Settings
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="modal-btn primary"
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
