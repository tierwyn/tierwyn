import { useEffect, useRef, useState } from 'react';
import type { VoiceCallInputMode } from '@tierwyn/shared';
import type { VoiceCallCaption, VoiceCallChip } from '../useVoiceCall.js';
import { heldLabel, type HeldCall } from '../voiceCall/heldCalls.js';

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
  /** Render only the indicator + controls row (used inside the open mobile composer sheet). */
  stripOnly?: boolean;
  /** Initial transcript visibility; defaults to expanded on narrow (mobile) screens only. */
  defaultExpanded?: boolean;
  awayTitle?: string;
  onReturn?: () => void;
  heldCount?: number;
}

/** Desktop composer is always open, so the transcript starts collapsed there.
 *  On mobile this bar only shows while the composer sheet is closed, so it starts expanded. */
function narrowScreen(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 768px)').matches;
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
  stripOnly = false, defaultExpanded,
  awayTitle, onReturn, heldCount = 0,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const push = inputMode === 'push';
  const [expanded, setExpanded] = useState(() => defaultExpanded ?? narrowScreen());
  const showCaptions = !stripOnly && expanded && captions.length > 0;

  useEffect(() => {
    // Inside the mobile sheet, focus belongs to the textarea (keyboard stays up).
    // Opening another chat must not steal focus from that chat's composer.
    if (!stripOnly && !awayTitle) rootRef.current?.focus();
  }, [stripOnly, awayTitle]);

  const chipText = chip === 'agent'
    ? `${CHIP_LABEL[chip]} (${formatElapsed(agentElapsedSec)})`
    : chipLabel(chip, inputMode, holding);

  return (
    <div
      ref={rootRef}
      className={`voice-call-bar${stripOnly ? ' is-strip' : ''}`}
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
            onContextMenu={(e) => e.preventDefault()}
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
        {awayTitle && (
          <span className="voice-call-away-text" title={awayTitle}>{awayTitle}</span>
        )}
        {onReturn && (
          <button type="button" className="voice-call-btn" onClick={onReturn} title="Go to the call conversation">
            Return
          </button>
        )}
        {heldCount > 0 && (
          <span className="voice-call-held-count">{heldCount} on hold</span>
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
        {!stripOnly && captions.length > 0 && (
          <button
            type="button"
            className="voice-call-btn voice-call-toggle"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            title={expanded ? 'Hide transcript' : 'Show transcript'}
            aria-label={expanded ? 'Hide transcript' : 'Show transcript'}
          >
            {expanded ? '▾' : '▸'}
          </button>
        )}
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
      {showCaptions && (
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

export function HeldCallRows({
  rows, notice, onOpen, onResume, onHangup,
}: {
  rows: HeldCall[];
  notice: string | null;
  onOpen: (r: HeldCall) => void;
  onResume: (r: HeldCall) => void;
  onHangup: (r: HeldCall) => void;
}) {
  if (!rows.length && !notice) return null;
  return (
    <>
      {notice && <div className="voice-call-error" role="alert">{notice}</div>}
      {rows.map((r) => (
        <div
          key={r.callId}
          className="voice-call-bar voice-call-away voice-call-held-row"
          role="status"
          aria-label={`Voice call on hold: ${r.title}`}
        >
          <div className="voice-call-bar-row">
            <button
              type="button"
              className="voice-call-held-title"
              onClick={() => onOpen(r)}
              title={r.title}
            >
              {r.title}
            </button>
            <span className="voice-call-held-label">{heldLabel(r)}</span>
            <button type="button" className="voice-call-btn" onClick={() => onResume(r)}>
              Resume
            </button>
            <button type="button" className="voice-call-btn voice-call-hangup" onClick={() => onHangup(r)}>
              Hang up
            </button>
          </div>
        </div>
      ))}
    </>
  );
}
