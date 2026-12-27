import React from 'react';
import type { AssistantDto } from '@tierwyn/shared';
import { coordinatorSummary } from '../projectAccess.js';
import type { SandboxControlState } from '../sandboxControl.js';

export interface SandboxInfoBarProps {
  isSuper: boolean;
  isIsolated: boolean;
  sandboxState: SandboxControlState | null;
  activeAssistant?: AssistantDto;
  superReadCount?: number;
  superDelegateCount?: number;
  onOpenAccess?: () => void;
}

const lockIcon = (
  <svg
    className="sandbox-info-bar-icon"
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

const chevronIcon = (
  <svg
    width="11"
    height="11"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

function renderItems(items: string[]) {
  return items.map((item, idx) => (
    <React.Fragment key={idx}>
      <span className="sandbox-info-bar-sep" aria-hidden="true">·</span>
      <span className="sandbox-info-bar-item">{item}</span>
    </React.Fragment>
  ));
}

export function SandboxInfoBar({
  isSuper,
  isIsolated,
  sandboxState,
  activeAssistant,
  superReadCount,
  superDelegateCount,
  onOpenAccess,
}: SandboxInfoBarProps) {
  if (isIsolated) {
    const pub = activeAssistant?.isolation.network.public;
    const loc = activeAssistant?.isolation.network.private;
    const netLabel = pub && loc ? 'public+local' : pub ? 'public' : loc ? 'local' : 'offline';
    const grantCount = activeAssistant?.grants.length ?? 0;
    const capId = activeAssistant?.isolation.defaultProfileId ?? 'minimal';
    const toolLabel = capId === 'all' ? 'all tools' : capId === 'minimal' ? '0 tools' : `${capId} tools`;
    const projectLabel = `${grantCount} ${grantCount === 1 ? 'project' : 'projects'}`;

    return (
      <button
        type="button"
        className="sandbox-info-bar is-interactive"
        onClick={onOpenAccess}
        title="View sandbox access"
        aria-label="View sandbox access"
      >
        <span className="sandbox-info-bar-main">
          {lockIcon}
          <span className="sandbox-info-bar-label">Assistant Sandbox</span>
          {renderItems([netLabel, toolLabel, projectLabel])}
        </span>
        <span className="sandbox-info-bar-action">
          Access
          {chevronIcon}
        </span>
      </button>
    );
  }

  if (isSuper) {
    const projectLabel = superReadCount != null
      ? coordinatorSummary(superReadCount, superDelegateCount ?? 0)
      : 'granted projects';

    return (
      <button
        type="button"
        className="sandbox-info-bar is-interactive"
        onClick={onOpenAccess}
        title="View Coordinator sandbox permissions"
        aria-label="View Coordinator sandbox permissions"
      >
        <span className="sandbox-info-bar-main">
          {lockIcon}
          <span className="sandbox-info-bar-label">Coordinator Sandbox</span>
          {renderItems(['Preset', 'Isolated home', projectLabel])}
        </span>
        <span className="sandbox-info-bar-action">
          Permissions
          {chevronIcon}
        </span>
      </button>
    );
  }

  if (sandboxState?.on) {
    return (
      <button
        type="button"
        className="sandbox-info-bar is-interactive"
        onClick={onOpenAccess}
        title="View project sandbox permissions"
        aria-label="View project sandbox permissions"
      >
        <span className="sandbox-info-bar-main">
          {lockIcon}
          <span className="sandbox-info-bar-label">Project Sandbox</span>
          {renderItems(['Preset', 'Project dir & caches', 'Isolated home', 'Host network'])}
        </span>
        <span className="sandbox-info-bar-action">
          Permissions
          {chevronIcon}
        </span>
      </button>
    );
  }

  return null;
}
