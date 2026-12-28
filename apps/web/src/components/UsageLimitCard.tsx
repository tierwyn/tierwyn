import { useEffect, useState } from 'react';
import type { AgentProfile, ContinueOption, SpawnMarker } from '@tierwyn/shared';
import { api } from '../api.js';
import { usageLimitCopy } from '../usageLimitCard.js';
import { ModelSelector } from './ModelSelector.js';

interface Props {
  marker: SpawnMarker;
  /** Only the newest, unsuperseded notice offers "Continue with …". */
  active: boolean;
  conversationId?: string;
  onOpenConversation?: (id: string) => void;
}

/** The picker groups by agent, so it needs profile-shaped rows. Hints go in the label: they do not block. */
function optionProfile(o: ContinueOption): AgentProfile {
  const notes = [o.limited ? 'at its limit' : '', o.dropsOptions ? 'Per-message options will not carry over.' : ''];
  return {
    id: o.profileId, agentType: o.agentType, model: o.model,
    label: [o.label, ...notes.filter(Boolean)].join(' — '),
  } as AgentProfile;
}

const NOTHING = 'Nothing to continue with: this notice may be out of date, or no other model is enabled.';

export function UsageLimitCard({ marker, active, conversationId, onOpenConversation }: Props) {
  const [options, setOptions] = useState<ContinueOption[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [timerId, setTimerId] = useState<string>();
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
    api.continueConversation(conversationId, profileId)
      .then(setTimerId, (e) => { fail(e); setBusy(false); });
  };

  // … unless that timer goes away first (operator cancelled its chip).
  useEffect(() => {
    if (!conversationId || !timerId) return;
    const check = () => {
      api.listConversationTimers(conversationId).then((timers) => {
        if (!timers.some((t) => t.id === timerId)) { setTimerId(undefined); setBusy(false); }
      }, () => {});
    };
    window.addEventListener('conversation-timers-changed', check);
    return () => window.removeEventListener('conversation-timers-changed', check);
  }, [conversationId, timerId]);

  const unavailable = Object.fromEntries(
    (options ?? []).flatMap((o) => (o.unavailable ? [[o.profileId, o.unavailable]] : [])),
  );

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
        {notice && active && (
          <>
            {options?.length === 0 && <div className="spawn-card-text">{NOTHING}</div>}
            {/* Stays mounted when the list is empty: reopening reloads it. */}
            <div style={{ marginTop: 6, maxWidth: 420 }}>
              <ModelSelector
                profiles={(options ?? []).map(optionProfile)}
                profilesLoaded={!!options || !!error}
                emptyCopy={error ? 'Could not load models. Reopen to retry.' : NOTHING}
                unavailable={unavailable}
                selectedProfileId=""
                placeholder="Continue with …"
                onChange={pick}
                onOpen={load}
                disabled={busy}
              />
            </div>
          </>
        )}
        {error && <div className="spawn-card-text" role="alert">{error}</div>}
      </div>
    </div>
  );
}
