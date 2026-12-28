import { useState, useEffect, useRef } from 'react';
import { sanitiseIsolation, type LocalRule } from '@tierwyn/shared';
import {
  getAssistantNetworkSuggestions,
  type AssistantNetworkSuggestion,
  type AssistantNetworkTestResult,
} from '../api.js';
import { formatNetworkTestResult, parseAssistantNetworkTarget } from '../assistantNetwork.js';

export interface LocalRulesEditorProps {
  /** "Would the sandbox let me reach this?" */
  onTest: (target: { host: string; port: number }) => Promise<AssistantNetworkTestResult>;
  /** Report every edit to the parent (which has its own Save); hides this editor's Save. */
  live?: boolean;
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
  onTest,
  live,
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

  const edit = (next: LocalRule[]) => {
    setDraft(next);
    if (live) onChange(next);
  };

  const addRule = (rule: LocalRule = { dest: '', ports: '80,443', label: '' }) => {
    edit([...draft, rule]);
  };

  const updateRule = (index: number, patch: Partial<LocalRule>) => {
    edit(draft.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const removeRule = (index: number) => {
    edit(draft.filter((_, i) => i !== index));
  };

  const destValid = draft.every((r) => r.dest.trim().length > 0);
  const dirty = !rulesEqual(draft, rules);
  const canSave = !disabled && dirty && destValid;

  const handleSave = () => {
    if (!canSave) return;
    onChange(draft.map((r) => ({ ...r, dest: r.dest.trim() })));
  };

  const handleTest = async () => {
    if (disabled || testBusy || !testUrl.trim()) return;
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
      const res = await onTest(parsed);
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
    // No <form> here: this sits inside other forms, so Enter must never submit them.
    <div
      className="pa-local-rules"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') e.preventDefault();
      }}
    >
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
        {!live && (
          <button
            type="button"
            onClick={handleSave}
            disabled={!canSave}
            className="modal-btn primary pa-btn-sm"
          >
            Save
          </button>
        )}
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

      <div className="pa-rule-test-row">
        <input
          type="text"
          value={testUrl}
          onChange={(e) => setTestUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleTest();
          }}
          placeholder="http://192.168.1.50:8080/health"
          disabled={disabled}
          className="modal-input"
          style={{ flex: 1 }}
        />
        <button
          type="button"
          onClick={() => void handleTest()}
          disabled={disabled || testBusy || !testUrl.trim()}
          className="modal-btn pa-btn-sm"
        >
          {testBusy ? 'Testing…' : 'Test'}
        </button>
      </div>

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
