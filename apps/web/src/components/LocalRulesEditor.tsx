import { useState, useEffect, useRef } from 'react';
import { sanitiseIsolation, type LocalRule } from '@tierwyn/shared';
import {
  getAssistantNetworkSuggestions,
  testAssistantNetwork,
  type AssistantNetworkSuggestion,
} from '../api.js';
import { formatNetworkTestResult, parseAssistantNetworkTarget } from '../assistantNetwork.js';

export interface LocalRulesEditorProps {
  assistantId: string;
  rules: LocalRule[];
  onChange: (rules: LocalRule[]) => void;
  disabled?: boolean;
}

/** Compare rules as the server stores them: trimmed, canonical ports, no duplicates, any order. */
export function rulesEqual(a: LocalRule[], b: LocalRule[]): boolean {
  const key = (rules: LocalRule[]) => {
    const saved = sanitiseIsolation({ network: { localRules: rules } });
    return JSON.stringify((saved.ok ? saved.value.network.localRules : rules).map((r) => JSON.stringify(r)).sort());
  };
  return key(a) === key(b);
}

/** Adopt refreshed server rules unless the editor holds an unsaved edit. */
export function nextDraft(draft: LocalRule[], previous: LocalRule[], rules: LocalRule[]): LocalRule[] {
  return rulesEqual(draft, previous) || rulesEqual(draft, rules) ? rules : draft;
}

export function LocalRulesEditor({
  assistantId,
  rules,
  onChange,
  disabled,
}: LocalRulesEditorProps) {
  const [draft, setDraft] = useState<LocalRule[]>(rules);
  const [suggestions, setSuggestions] = useState<AssistantNetworkSuggestion[]>([]);
  const [testUrl, setTestUrl] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const lastSyncedRules = useRef(rules);

  useEffect(() => {
    // Refreshes after a restart or another settings change must not erase edits
    // that are still only in this editor. Adopt new server state when the draft
    // was unchanged since the previous sync, or when it already matches it
    // (the latter is the normal post-save acknowledgement).
    const previous = lastSyncedRules.current;
    setDraft((current) => nextDraft(current, previous, rules));
    lastSyncedRules.current = rules;
  }, [rules]);

  useEffect(() => {
    const ac = new AbortController();
    getAssistantNetworkSuggestions(ac.signal)
      .then((res) => setSuggestions(res.suggestions))
      .catch(() => {});
    return () => ac.abort();
  }, []);

  const addRule = (rule: LocalRule = { dest: '', ports: '80,443', label: '' }) => {
    setDraft((prev) => [...prev, rule]);
  };

  const updateRule = (index: number, patch: Partial<LocalRule>) => {
    setDraft((prev) => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const removeRule = (index: number) => {
    setDraft((prev) => prev.filter((_, i) => i !== index));
  };

  const destValid = draft.every((r) => r.dest.trim().length > 0);
  const dirty = !rulesEqual(draft, rules);
  const canSave = !disabled && dirty && destValid;

  const handleSave = () => {
    if (!canSave) return;
    onChange(draft.map((r) => ({ ...r, dest: r.dest.trim() })));
  };

  const handleTest = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseAssistantNetworkTarget(testUrl);
    if (!parsed) {
      setTestOk(false);
      setTestResult('Host and port required');
      return;
    }
    setTestBusy(true);
    setTestResult(null);
    setTestOk(null);
    try {
      const res = await testAssistantNetwork(assistantId, parsed);
      setTestOk(res.allow);
      setTestResult(formatNetworkTestResult(res));
    } catch (err) {
      setTestOk(false);
      setTestResult(err instanceof Error ? err.message : 'Test failed');
    } finally {
      setTestBusy(false);
    }
  };

  return (
    <div className="pa-local-rules">
      <div className="modal-hint">
        Reaches HTTP services on your LAN but never this computer. IP and range rules cover addresses and local
        names such as nas.lan. For a device on a normal domain name, add a name rule like *.home.example.com.
      </div>

      {draft.length > 0 && (
        <div className="pa-rule-list">
          {draft.map((rule, i) => (
            <div key={i} className="pa-rule-row">
              <input
                type="text"
                value={rule.dest}
                onChange={(e) => updateRule(i, { dest: e.target.value })}
                placeholder="IP, CIDR, or host.lan"
                disabled={disabled}
                className="modal-input pa-rule-dest"
              />
              <input
                type="text"
                value={rule.ports}
                onChange={(e) => updateRule(i, { ports: e.target.value })}
                placeholder="80,443 or *"
                disabled={disabled}
                className="modal-input pa-rule-ports"
              />
              <input
                type="text"
                value={rule.label ?? ''}
                onChange={(e) => updateRule(i, { label: e.target.value })}
                placeholder="Label"
                disabled={disabled}
                className="modal-input pa-rule-label"
              />
              <button
                type="button"
                onClick={() => removeRule(i)}
                disabled={disabled}
                title="Remove rule"
                className="pa-rule-remove"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="pa-rule-actions">
        <button
          type="button"
          onClick={() => addRule()}
          disabled={disabled}
          className="modal-btn pa-btn-sm"
        >
          + Add rule
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={!canSave}
          className="modal-btn primary pa-btn-sm"
        >
          Save
        </button>
        {suggestions.map((s, idx) => (
          <button
            key={`${s.dest}-${s.ports}-${idx}`}
            type="button"
            onClick={() => addRule({ dest: s.dest, ports: s.ports, label: s.label })}
            disabled={disabled}
            className="modal-btn pa-btn-sm"
          >
            + {s.label ? `${s.label} (${s.dest}:${s.ports})` : `${s.dest}:${s.ports}`}
          </button>
        ))}
      </div>

      <form onSubmit={handleTest} className="pa-rule-test-row">
        <input
          type="text"
          value={testUrl}
          onChange={(e) => setTestUrl(e.target.value)}
          placeholder="http://192.168.1.50:8080/health"
          disabled={disabled}
          className="modal-input"
          style={{ flex: 1 }}
        />
        <button
          type="submit"
          disabled={disabled || testBusy || !testUrl.trim()}
          className="modal-btn pa-btn-sm"
        >
          {testBusy ? 'Testing…' : 'Test'}
        </button>
      </form>

      {testResult && (
        <div
          className={`pa-test-result ${testOk ? 'is-ok' : 'is-err'}`}
        >
          {testResult}
        </div>
      )}
    </div>
  );
}
