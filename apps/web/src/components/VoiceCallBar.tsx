import { useEffect, useRef } from 'react';
import type { VoiceCallCaption, VoiceCallChip } from '../useVoiceCall.js';

interface Props {
  chip: VoiceCallChip;
  level: number;
  muted: boolean;
  captions: VoiceCallCaption[];
  error: string | null;
  agentElapsedSec: number;
  pendingSend?: string | null;
  onMute: () => void;
  onHangup: () => void;
  onCancelSend?: () => void;
}

const CHIP_LABEL: Record<VoiceCallChip, string> = {
  listening: 'Listening',
  hearing: 'Hearing…',
  thinking: 'Thinking…',
  speaking: 'Speaking',
  muted: 'Muted',
  agent: 'Agent working',
};

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function captionPrefix(kind: VoiceCallCaption['kind']): string {
  if (kind === 'you') return 'You:';
  if (kind === 'voice') return 'Voice:';
  if (kind === 'sent') return '→ sent to agent';
  return '→ queued for agent';
}

export function VoiceCallBar({
  chip, level, muted, captions, error, agentElapsedSec, pendingSend, onMute, onHangup, onCancelSend,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  return (
    <div
      ref={rootRef}
      className="voice-call-bar"
      tabIndex={0}
      role="region"
      aria-label="Voice call"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onHangup();
        }
      }}
    >
      <div className="voice-call-bar-row">
        <span className={`voice-call-chip voice-call-chip-${chip}`}>
          {chip === 'agent' ? `${CHIP_LABEL[chip]} (${formatElapsed(agentElapsedSec)})` : CHIP_LABEL[chip]}
        </span>
        <span className="voice-call-meter" aria-hidden="true">
          <span className="voice-call-meter-fill" style={{ width: `${Math.round(Math.min(1, level) * 100)}%` }} />
        </span>
        <button
          type="button"
          className={`voice-call-btn${muted ? ' is-on' : ''}`}
          onClick={onMute}
          aria-pressed={muted}
          title={muted ? 'Unmute' : 'Mute'}
        >
          {muted ? 'Unmute' : 'Mute'}
        </button>
        <button
          type="button"
          className="voice-call-btn voice-call-hangup"
          onClick={onHangup}
          title="Hang up"
        >
          Hang up
        </button>
      </div>
      {error && <div className="voice-call-error" role="alert">{error}</div>}
      {pendingSend && (
        <div className="voice-call-sending" role="status">
          <span>Sending: {pendingSend}</span>
          <button
            type="button"
            className="voice-call-btn"
            onClick={onCancelSend}
            title="Cancel send"
            aria-label="Cancel send"
          >
            ✕
          </button>
        </div>
      )}
      {captions.length > 0 && (
        <ul className="voice-call-captions">
          {captions.map((c) => (
            <li key={c.id} className={`voice-call-caption voice-call-caption-${c.kind}`}>
              {c.kind === 'sent' || c.kind === 'queued'
                ? captionPrefix(c.kind)
                : <>{captionPrefix(c.kind)} {c.text}</>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
