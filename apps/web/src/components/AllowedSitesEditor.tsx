import { useState } from 'react';
import { MAX_ALLOW_HOSTS, normaliseAllowHost } from '@tierwyn/shared';

interface AllowedSitesEditorProps {
  sites: string[];
  onChange: (sites: string[]) => Promise<boolean>;
  disabled?: boolean;
}

export function AllowedSitesEditor({ sites, onChange, disabled }: AllowedSitesEditorProps) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const host = normaliseAllowHost(draft);
    if (!host) {
      setError('Enter just the site name, like openrouter.ai (no https:// or path).');
      return;
    }
    if (!sites.includes(host) && sites.length >= MAX_ALLOW_HOSTS) {
      setError(`At most ${MAX_ALLOW_HOSTS} sites.`);
      return;
    }
    setError(null);
    if (sites.includes(host) || (await onChange([...sites, host]))) setDraft('');
  };

  return (
    <div className="pa-local-rules">
      <strong>Allowed sites</strong>
      <div className="modal-hint">
        Reachable on port 443 even with Public internet off, for example another model provider. Anything this
        Assistant can read could be sent to these sites.
      </div>
      {sites.length > 0 && (
        <div className="pa-rule-list">
          {sites.map((site) => (
            <div key={site} className="pa-site-row">
              <span>{site}</span>
              <button
                type="button"
                className="pa-rule-remove"
                disabled={disabled}
                title="Remove site"
                aria-label={`Remove ${site}`}
                onClick={() => void onChange(sites.filter((s) => s !== site))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <form className="pa-site-row" onSubmit={(e) => void add(e)}>
        <input
          type="text"
          className="modal-input"
          aria-label="Site to allow"
          placeholder="api.example.com"
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="modal-btn" disabled={disabled || !draft.trim()}>
          Add
        </button>
      </form>
      {error && <div className="modal-hint" role="alert">{error}</div>}
    </div>
  );
}
