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

/** Safe bypass auto-allow: prefer allow_once → allow_session → any allow* → options[0].
 *  Never picks allow_always ahead of allow_once (avoids mutating permanent allowlists). */
export function pickAcpAutoAllow(options: readonly AcpPermissionOption[]): AcpPermissionOption | undefined {
  return (
    options.find((o) => o.kind === 'allow_once')
    ?? options.find((o) => o.kind === 'allow_session')
    ?? options.find((o) => (o.kind ?? '').includes('allow'))
    ?? options[0]
  );
}
