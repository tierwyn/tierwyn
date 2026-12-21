import { useEffect, useRef } from 'react';
import type { VoiceCallInputMode } from '@tierwyn/shared';
import type { VoiceCallCaption, VoiceCallChip } from '../useVoiceCall.js';

interface Props {
  chip: VoiceCallChip;
  level: number;
  muted: boolean;
  captions: VoiceCallCaption[];
  error: string | null;
  agentElapsedSec: number;
  pendingSend?: string | null;
  inputMode?: VoiceCallInputMode;
  holding?: boolean;
  onMute: () => void;
  onHangup: () => void;
  onCancelSend?: () => void;
  onToggleInputMode?: () => void;
  onPttDown?: () => void;
  onPttUp?: () => void;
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

function chipLabel(chip: VoiceCallChip, inputMode: VoiceCallInputMode, holding: boolean): string {
  if (inputMode === 'push' && (chip === 'listening' || chip === 'hearing')) {
    return holding ? 'Hearing…' : 'Hold to talk';
  }
  return CHIP_LABEL[chip];
}

export function VoiceCallBar({
  chip, level, muted, captions, error, agentElapsedSec, pendingSend,
  inputMode = 'auto', holding = false,
  onMute, onHangup, onCancelSend, onToggleInputMode, onPttDown, onPttUp,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const push = inputMode === 'push';

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  const chipText = chip === 'agent'
    ? `${CHIP_LABEL[chip]} (${formatElapsed(agentElapsedSec)})`
    : chipLabel(chip, inputMode, holding);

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
        {push ? (
          <button
            type="button"
            className={`voice-call-chip voice-call-chip-${chip} is-ptt${holding ? ' is-held' : ''}`}
            aria-pressed={holding}
            title="Hold to talk"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              onPttDown?.();
            }}
            onPointerUp={() => onPttUp?.()}
            onPointerCancel={() => onPttUp?.()}
            onKeyDown={(e) => {
              if (e.key !== ' ' && e.key !== 'Spacebar') return;
              e.preventDefault();
              if (!e.repeat) onPttDown?.();
            }}
            onKeyUp={(e) => {
              if (e.key !== ' ' && e.key !== 'Spacebar') return;
              e.preventDefault();
              onPttUp?.();
            }}
          >
            {chipText}
          </button>
        ) : (
          <span className={`voice-call-chip voice-call-chip-${chip}`}>
            {chipText}
          </span>
        )}
        <span className="voice-call-meter" aria-hidden="true">
          <span className="voice-call-meter-fill" style={{ width: `${Math.round(Math.min(1, level) * 100)}%` }} />
        </span>
        <button
          type="button"
          className={`voice-call-btn${push ? ' is-on' : ''}`}
          onClick={onToggleInputMode}
          aria-pressed={push}
          title={push ? 'Switch to hands-free' : 'Switch to push to talk'}
        >
          {push ? 'Push' : 'Auto'}
        </button>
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

/** Slim banner shown while viewing a chat other than the one hosting the call. */
export function VoiceCallAwayBanner({ title, onReturn, onHangup }: {
  title: string;
  onReturn: () => void;
  onHangup: () => void;
}) {
  return (
    <div className="voice-call-bar voice-call-away" role="status" aria-label="Voice call in another conversation">
      <div className="voice-call-bar-row">
        <span className="voice-call-away-text" title={title}>📞 On call in <strong>{title}</strong></span>
        <button type="button" className="voice-call-btn" onClick={onReturn} title="Go to the call conversation">
          Return
        </button>
        <button type="button" className="voice-call-btn voice-call-hangup" onClick={onHangup} title="Hang up">
          Hang up
        </button>
      </div>
    </div>
  );
}
