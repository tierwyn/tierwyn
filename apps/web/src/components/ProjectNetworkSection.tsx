import type { ProjectSandboxConfig, IsolationNetwork } from '@tierwyn/shared';
import type { AssistantNetworkTestResult } from '../api.js';
import { projectNetworkSummary } from '../sandboxControl.js';
import { AllowedSitesEditor } from './AllowedSitesEditor.js';
import { LocalRulesEditor } from './LocalRulesEditor.js';

const WARN_STYLE = { color: 'var(--color-warning, var(--c-amber-500))', marginTop: 6, fontSize: '0.88em', lineHeight: 1.4 };

function Toggle({ label, on, disabled, onToggle }: { label: string; on: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <div
      className="modal-field-row"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        marginTop: 10,
      }}
    >
      <span className="modal-label" style={{ margin: 0 }}>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        disabled={disabled}
        className={`toggle-switch${on ? ' on' : ''}`}
        style={{ flexShrink: 0 }}
        onClick={onToggle}
      >
        <span className="toggle-knob" />
      </button>
    </div>
  );
}

/** Network part of the Custom sandbox editor. Edits a draft; the modal's Save stores it. */
export function ProjectNetworkSection({
  config,
  onChange,
  disabled,
  hasRwPaths,
  hostName,
  onTest,
}: {
  config: ProjectSandboxConfig;
  onChange: (next: ProjectSandboxConfig) => void;
  disabled?: boolean;
  hasRwPaths?: boolean;
  /** Remote-host projects only: display name of the remote host (replaces "this computer"). */
  hostName?: string;
  onTest: (target: { host: string; port: number }) => Promise<AssistantNetworkTestResult>;
}) {
  const controlled = config.networkMode === 'controlled';
  const net = config.network;
  const setNet = (patch: Partial<IsolationNetwork>) => onChange({ ...config, network: { ...net, ...patch } });
  const hostPossessive = hostName ? `${hostName}'s` : "this computer's";
  const hostLabel = hostName ?? 'this computer';

  return (
    <div style={{ marginTop: 10 }}>
      <Toggle
        label="Control network access"
        on={controlled}
        disabled={disabled}
        onToggle={() => onChange({ ...config, networkMode: controlled ? 'host' : 'controlled' })}
      />
      {!controlled && (
        <div style={WARN_STYLE}>Warning: agents have {hostPossessive} full network access.</div>
      )}
      {hasRwPaths && (
        <div style={WARN_STYLE}>Warning: read-write custom paths let agents change files outside the project.</div>
      )}
      {controlled && (
        <>
          <div className="modal-hint" style={{ marginTop: 4 }}>
            With Internet off, built-in model hosts are provided for Claude Code, Codex, Pi, Antigravity, DeepSeek,
            Kiro, Kimi Code, Qwen Code, KiloCode, OpenCode and GitHub Copilot (other stdio agents such as Grok Build
            or Hermes can still run when you add their provider under Allowed sites; OpenClaw is not supported under a
            controlled network). {hostName
              ? 'Hub plugin calls and hub MCP servers are blocked unless allowed below. '
              : 'Hub plugin calls are blocked unless allowed below. '}
            Provider-side web search is turned off for Claude Code and Codex, not covered for the others.{' '}
            {hostName
              ? `MCP servers running on ${hostLabel} follow these sandbox rules; `
              : 'MCP servers on this computer are unreachable, '}
            and dev servers an agent starts cannot be opened from your browser.
          </div>
          <Toggle label="Internet" on={net.public} disabled={disabled} onToggle={() => setNet({ public: !net.public })} />
          {net.public && (
            <div style={WARN_STYLE}>Warning: anything the agent can read could be sent to any public site.</div>
          )}
          {!net.public && (
            <>
              <Toggle
                label={hostName ? 'Allow hub plugins and MCP' : 'Allow hub plugins'}
                on={config.hubPlugins === true}
                disabled={disabled}
                onToggle={() => onChange({ ...config, hubPlugins: config.hubPlugins === true ? undefined : true })}
              />
              <div className="modal-hint" style={{ marginTop: 4 }}>
                {hostName
                  ? 'Plugins and hub MCP servers still run on the hub with its normal network access. An agent can use them to fetch pages or send out anything it can read, even with Internet off. Each chat\'s capability profile decides which plugins it can call; the default allows all enabled plugins.'
                  : 'Plugins run on this computer with its normal network access. An agent can use them to fetch pages or send out anything it can read, even with Internet off. Each chat\'s capability profile decides which plugins it can call; the default allows all enabled plugins.'}
              </div>
            </>
          )}
          <AllowedSitesEditor
            sites={net.allowHosts ?? []}
            disabled={disabled}
            onChange={async (allowHosts) => { setNet({ allowHosts }); return true; }}
          />
          <Toggle label="Local network" on={net.private} disabled={disabled} onToggle={() => setNet({ private: !net.private })} />
          {net.private && (
            <>
              <div className="modal-hint">
                HTTP and HTTPS style clients only: database and other raw TCP tools (psql, ssh) will not connect.
                Use <code>private</code> as the destination to allow the whole local network
                {hostName ? ` on ${hostLabel} (${hostLabel}'s own addresses and the hub's private address remain blocked)` : ''}.
              </div>
              <LocalRulesEditor
                live
                rules={net.localRules}
                disabled={disabled}
                onChange={(localRules) => setNet({ localRules })}
                onTest={onTest}
              />
            </>
          )}
          <div className="modal-hint" style={{ marginTop: 8 }}>{projectNetworkSummary(net, config.hubPlugins, hostName)}</div>
        </>
      )}
    </div>
  );
}
