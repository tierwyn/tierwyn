import type { InteractionChoice } from '@tierwyn/shared';

export interface AcpPermissionOption {
  optionId: string;
  kind?: string;
  label?: string;
  name?: string;
}

const KIND_LABELS: Record<string, string> = {
  allow_once: 'Allow once',
  allow_session: 'Allow for session',
  allow_always: 'Allow always',
  reject_once: 'Deny',
  reject_always: 'Always deny',
  deny: 'Deny',
};

/** Friendly button labels for ACP permission options, preserving allow_session. */
export function formatAcpPermissionChoices(options: readonly AcpPermissionOption[]): InteractionChoice[] {
  return options.map((o) => {
    const explicit = o.name?.trim() || o.label?.trim();
    const kindLabel = o.kind ? KIND_LABELS[o.kind] : undefined;
    return {
      id: o.optionId,
      label: explicit || kindLabel || o.kind || o.optionId,
    };
  });
}

const ALLOW_ONCE_OPTION_ID = /^allow[_-]?once$/i;

/** Auto-allow for bypass/questions: allow_once → allow_session → none (caller cancels).
 *  Never allow_always (persists an allowlist in the agent) and never an unknown option.
 *  Kind-less options whose optionId is allow_once / allow-once / allowonce are accepted
 *  (Kiro sometimes omits kind). */
export function pickAcpAutoAllow(options: readonly AcpPermissionOption[]): AcpPermissionOption | undefined {
  return (
    options.find((o) => o.kind === 'allow_once')
    ?? options.find((o) => o.kind === 'allow_session')
    ?? options.find((o) => o.kind === undefined && ALLOW_ONCE_OPTION_ID.test(o.optionId))
  );
}
