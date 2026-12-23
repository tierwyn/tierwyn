import { useState } from 'react';
import type { ContinueOption, SpawnMarker } from '@tierwyn/shared';
import { api } from '../api.js';
import { usageLimitCopy } from '../usageLimitCard.js';
import { SelectDropdown, type SelectDropdownOption } from './SelectDropdown.js';

interface Props {
  marker: SpawnMarker;
  /** Only the newest, unsuperseded notice offers "Continue with …". */
  active: boolean;
  conversationId?: string;
  isChild: boolean;
  onOpenSettings?: () => void;
  onOpenConversation?: (id: string) => void;
}

function optionLabel(o: ContinueOption): string {
  const notes = [
    o.unavailable ? `unavailable: ${o.unavailable}` : o.limited ? 'at its limit' : '',
    o.dropsOptions ? 'Per-message options will not carry over.' : '',
  ].filter(Boolean);
  return [o.label, ...notes].join(' — ');
}

export function UsageLimitCard({ marker, active, conversationId, isChild, onOpenSettings, onOpenConversation }: Props) {
  const [options, setOptions] = useState<ContinueOption[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const notice = marker.usageLimit;
  const copy = notice ? usageLimitCopy(notice) : undefined;
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  // Loaded when the menu opens, not on render: each load may probe usage.
  const load = () => {
    if (!conversationId) return;
    setError(undefined);
    api.continueOptions(conversationId).then(setOptions, fail);
  };
  const pick = (profileId: string) => {
    if (!conversationId || !profileId) return;
    setBusy(true);
    setError(undefined);
    // Stays disabled after a success; the resumed prompt retires this notice.
    api.continueConversation(conversationId, profileId).catch((e) => { fail(e); setBusy(false); });
  };

  const menu: SelectDropdownOption[] = [
    { value: '', label: 'Continue with …', disabled: true },
    ...(options
      ? options.map((o) => ({ value: o.profileId, label: optionLabel(o), disabled: !!o.unavailable }))
      : [{ value: 'loading', label: 'Loading…', disabled: true }]),
  ];

  return (
    <div className="event-spawn-card spawn-stalled">
      <div className="spawn-card-header">⚠ {copy?.title ?? 'Usage limit'}</div>
      <div className="spawn-card-body">
        <div className="spawn-card-text">{copy?.body ?? marker.text}</div>
        {!notice && marker.childConversationId && (
          <button className="spawn-card-link" onClick={() => onOpenConversation?.(marker.childConversationId)}>
            {marker.childTitle ?? marker.childConversationId}
          </button>
        )}
        {notice && active && (options && options.length === 0
          ? (
            <div className="spawn-card-text">
              {isChild ? 'This role has no fallback models.' : (
                <>
                  No fallback models are set for this chat.{' '}
                  <button type="button" className="spawn-card-link" onClick={onOpenSettings}>Open setting</button>
                </>
              )}
            </div>
          )
          : (
            <div style={{ marginTop: 6, maxWidth: 420 }}>
              <SelectDropdown options={menu} value="" onChange={pick} onOpen={load} disabled={busy} />
            </div>
          ))}
        {error && <div className="spawn-card-text" role="alert">Could not continue: {error}</div>}
      </div>
    </div>
  );
}
