import type { Project, SuperExposureRow, SuperLevel } from '@tierwyn/shared';

/** One row of the shared project-access list. `observe` is shown as Read, `request` as Read + delegate. */
export interface AccessRow {
  id: string;
  name: string;
  note?: string;
  level: SuperLevel | null;
  /** Coordinators can delegate; Assistants are Read only. */
  canDelegate: boolean;
  disabledReason?: string;
}

export const ACCESS_LABELS = { none: 'None', observe: 'Read', request: 'Read + delegate' } as const;
export const ACCESS_HINTS = {
  none: 'Cannot see this project',
  observe: 'Can look, but not start work',
  request: 'Can also ask for work to be done',
} as const;

export const HOST_BLOCKED_REASON = 'Enable Coordinator access in Settings → Remote Hosts';
export const ASSISTANT_REMOTE_REASON = 'On another computer, so Assistants cannot use it';

export function coordinatorRow(row: SuperExposureRow): AccessRow {
  return {
    id: row.projectId,
    name: row.projectName,
    note: row.hostName ?? undefined,
    level: row.level,
    canDelegate: true,
    ...(row.blocked === 'host_opt_in' ? { disabledReason: HOST_BLOCKED_REASON } : {}),
  };
}

/** Rows for a Coordinator that does not exist yet (no exposure to fetch). */
export function newCoordinatorRows(
  projects: readonly Project[],
  hosts: readonly { id: string; name: string; superAccess?: boolean }[],
  levels: ReadonlyMap<string, SuperLevel>,
): AccessRow[] {
  return projects
    .filter((p) => p.kind !== 'isolated' && !p.system)
    .map((p) => {
      const host = p.remoteHostId ? hosts.find((h) => h.id === p.remoteHostId) : undefined;
      return {
        id: p.id,
        name: p.name,
        note: host?.name,
        level: levels.get(p.id) ?? null,
        canDelegate: true,
        ...(p.remoteHostId && !host?.superAccess ? { disabledReason: HOST_BLOCKED_REASON } : {}),
      };
    });
}

export function assistantRows(projects: readonly Project[], grantedIds: ReadonlySet<string>): AccessRow[] {
  return projects
    .filter((p) => p.kind !== 'isolated' && !p.system)
    .map((p) => ({
      id: p.id,
      name: p.name,
      level: grantedIds.has(p.id) ? 'observe' as const : null,
      canDelegate: false,
      ...(p.remoteHostId ? { disabledReason: ASSISTANT_REMOTE_REASON } : {}),
    }));
}

export function coordinatorSummary(reads: number, delegates: number): string {
  return `Reads ${reads} ${reads === 1 ? 'project' : 'projects'} · can delegate to ${delegates}`;
}

/** Read + delegate together with auto-approve lets work start unchecked: confirm first. */
export function needsDelegateConfirm(
  next: SuperLevel | null,
  prev: SuperLevel | null,
  autoApprove: boolean,
): boolean {
  return autoApprove && next === 'request' && prev !== 'request';
}
