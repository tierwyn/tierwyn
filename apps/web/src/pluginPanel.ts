import type { PluginCredentialStatus, PluginInvocationRow } from '@tierwyn/shared';

function vaultDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Operator-facing credential row label. Never includes a secret value. */
export function credentialRowLabel(status: PluginCredentialStatus): string {
  if (status.needsReentry) return 'Set (vault, needs re-entry)';
  if (!status.configured) return 'Not set';
  if (status.source === 'vault' && status.updatedAt != null) {
    return `Set (vault, ${vaultDate(status.updatedAt)})`;
  }
  if (status.source === 'vault') return 'Set (vault)';
  return 'Set (env, restart to change)';
}

/** One-line invocation summary. `error` is already safe text from the server. */
export function invocationLine(row: PluginInvocationRow): string {
  const when = Number.isFinite(row.ts) ? new Date(row.ts).toISOString() : String(row.ts);
  const caller = row.callerKind + (row.conversationId ? ` ${row.conversationId}` : '');
  const result = row.ok ? 'ok' : 'fail';
  const err = row.error ? ` ${row.error}` : '';
  return `${when} ${row.capability} ${caller} ${result} ${row.durationMs}ms${err}`;
}

export function deleteConfirmText(p: { id: string; name: string }): string {
  return `Delete plugin "${p.name}" (${p.id})? Its files, stored credentials, settings and invocation history will be removed.`;
}

export type ReplaceKind = 'upgrade' | 'same' | 'downgrade';

export interface ReplaceConfirmInfo {
  kind: ReplaceKind;
  title: string;
  message: string;
  confirmLabel: string;
}

/** Compare dotted numeric version strings (e.g. "2.0.0" vs "1.0.0"). Returns -1, 0, or 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function replaceConfirmInfo(
  id: string,
  installedVersion: string,
  incomingVersion: string,
): ReplaceConfirmInfo {
  const cmp = compareVersions(incomingVersion, installedVersion);
  if (cmp === 0) {
    return {
      kind: 'same',
      title: 'Same Version Already Installed',
      message: `${id} v${installedVersion} is already installed. Would you like to proceed anyway? API keys, enabled state and the call log are kept.`,
      confirmLabel: 'Proceed Anyway',
    };
  }
  if (cmp < 0) {
    return {
      kind: 'downgrade',
      title: 'Downgrade Plugin?',
      message: `Warning: v${incomingVersion} is older than the currently installed ${id} v${installedVersion}. Downgrading may remove newer features or fixes. API keys, enabled state and the call log are kept.`,
      confirmLabel: 'Downgrade',
    };
  }
  return {
    kind: 'upgrade',
    title: 'Update Plugin',
    message: `Replace ${id} v${installedVersion} with v${incomingVersion}? API keys, enabled state and the call log are kept.`,
    confirmLabel: 'Update',
  };
}

export function replaceConfirmText(id: string, installedVersion: string, incomingVersion: string): string {
  return replaceConfirmInfo(id, installedVersion, incomingVersion).message;
}

export function updatedNoticeText(u: { id: string; from: string; to: string; restartRecommended: boolean }): string {
  const base = `Updated ${u.id} v${u.from} → v${u.to}.`;
  return u.restartRecommended
    ? `${base} Restart Tierwyn (\`tierwyn restart\`) to load all of this plugin's files.`
    : base;
}

export function isPluginArchiveName(name: string): boolean {
  return /\.(tar\.gz|tgz)$/i.test(name);
}
