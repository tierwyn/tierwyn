import { useEffect, useRef, useState } from 'react';
import { VOICE_CALL_DEFAULTS, type VoiceCallInputMode } from '@tierwyn/shared';
import type { VoiceCallCaption, VoiceCallChip } from '../useVoiceCall.js';
import { heldLabel, type HeldCall } from '../voiceCall/heldCalls.js';
import { swipedToLock } from '../voiceCall/pushToTalk.js';
import { handleContainerArrowNav } from '../keyboardNav.js';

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
  mics?: { id: string; label: string }[];
  micId?: string;
  onSelectMic?: (deviceId: string) => void;
  onHangup: () => void;
  onCancelSend?: () => void;
  onToggleInputMode?: () => void;
  onPttDown?: () => void;
  onPttUp?: (tapLocks?: boolean) => void;
  /** Seconds recorded while locked; null/undefined when not locked. */
  lockedSec?: number | null;
  lockLimitSec?: number;
  onPttLock?: () => void;
  onPttSend?: () => void;
  onPttCancel?: () => void;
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

/** Main pointer is a mouse or trackpad, which clicks to lock instead of sliding up. */
function mouseScreen(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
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

/** iOS selects nearby text on a long press even when the button itself is unselectable.
 *  React's touchstart is passive, so this has to be a native listener — and must be
 *  removed on cleanup so a reused/unmounted button never leaks click-suppressing preventDefault. */
export function attachLongPressBlocker(el: EventTarget): () => void {
  const block = (e: Event) => e.preventDefault();
  el.addEventListener('touchstart', block, { passive: false });
  return () => el.removeEventListener('touchstart', block);
}

function captionPrefix(kind: VoiceCallCaption['kind']): string {
  if (kind === 'you') return 'You:';
  if (kind === 'voice') return 'Voice:';
  if (kind === 'ignored') return 'Ignored as noise:';
  if (kind === 'sent') return '→ sent to agent';
  return '→ queued for agent';
}

function MicIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg
      className={`voice-call-icon voice-call-icon-mic${filled ? ' is-filled' : ''}`}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" fill={filled ? 'currentColor' : 'none'} />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}

function SpeakerIcon() {
  return (
    <svg
      className="voice-call-icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M11 5 6 9H2v6h4l5 4V5Z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
      <path d="M19 5a10 10 0 0 1 0 14" />
    </svg>
  );
}

function ChevronUpIcon() {
  return (
    <svg
      className="voice-call-icon voice-call-icon-chevron"
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m18 15-6-6-6 6" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      className="voice-call-icon voice-call-icon-lock"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="14" height="10" x="5" y="11" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      className="voice-call-icon voice-call-icon-send"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      className="voice-call-icon voice-call-icon-cancel"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

export function VoiceCallBar({
  chip, level, muted, captions, error, agentElapsedSec, pendingSend,
  inputMode = 'auto', holding = false,
  mics = [], micId = '', onSelectMic, onMute, onHangup, onCancelSend, onToggleInputMode, onPttDown, onPttUp,
  lockedSec = null, lockLimitSec = VOICE_CALL_DEFAULTS.lockRecordLimitSec, onPttLock, onPttSend, onPttCancel,
  stripOnly = false, defaultExpanded,
  awayTitle, onReturn, heldCount = 0,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const pttBtnRef = useRef<HTMLButtonElement>(null);
  const sendBtnRef = useRef<HTMLButtonElement>(null);
  const pressYRef = useRef(0);
  /** Last press came from a mouse or the keyboard, where a quick tap locks. */
  const [tapLocks, setTapLocks] = useState(false);
  const push = inputMode === 'push';
  const locked = lockedSec != null;
  const [expanded, setExpanded] = useState(() => defaultExpanded ?? narrowScreen());
  const showCaptions = !stripOnly && expanded && captions.length > 0;

  useEffect(() => {
    if (!push || locked || !pttBtnRef.current) return;
    return attachLongPressBlocker(pttBtnRef.current);
  }, [push, locked]);

  useEffect(() => {
    // The pressed button is swapped out on lock and back on send; keep the keyboard on it
    // (Space sends, Escape discards) unless the operator has moved focus elsewhere.
    if (!tapLocks) return;
    if (locked) sendBtnRef.current?.focus();
    else if (document.activeElement === document.body) pttBtnRef.current?.focus();
  }, [tapLocks, locked]);

  useEffect(() => {
    // Inside the mobile sheet, focus belongs to the textarea (keyboard stays up).
    // Opening another chat must not steal focus from that chat's composer.
    if (!stripOnly && !awayTitle) rootRef.current?.focus();
  }, [stripOnly, awayTitle]);

  const chipText = chip === 'agent'
    ? `${CHIP_LABEL[chip]} (${formatElapsed(agentElapsedSec)})`
    : CHIP_LABEL[chip];
  const pttLabel = holding
    ? (tapLocks ? 'Recording — release to send' : 'Recording — release to send, slide up to lock')
    : mouseScreen()
      ? 'Click to start recording, or hold and release to send'
      : 'Hold to record — slide up to lock';
  const showPushStatusChip = push && !locked && chip !== 'listening' && chip !== 'hearing';

  // Click-locked, ✓ takes the talk button's place: clicking the same spot again sends, never discards.
  const cancelBtn = (
    <button
      key="ptt-cancel"
      type="button"
      className="voice-call-btn voice-call-rec-btn"
      onClick={onPttCancel}
      title="Discard recording"
      aria-label="Discard recording"
    >
      <CloseIcon />
    </button>
  );
  const sendBtn = (
    <button
      key="ptt-send"
      ref={sendBtnRef}
      type="button"
      className="voice-call-btn voice-call-rec-btn voice-call-rec-send"
      onClick={onPttSend}
      title="Recording locked — tap to send"
      aria-label="Recording locked — tap to send"
    >
      <CheckIcon />
    </button>
  );

  return (
    <div
      ref={rootRef}
      className={`voice-call-bar${stripOnly ? ' is-strip' : ''}${holding && !locked ? ' is-holding' : ''}`}
      tabIndex={0}
      role="region"
      aria-label="Voice call"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          // A held Escape that just discarded must not go on to hang up.
          if (e.repeat) return;
          if (locked) onPttCancel?.();
          else onHangup();
          return;
        }
        handleContainerArrowNav(e, { horizontalOnly: true });
      }}
    >
      <div className="voice-call-bar-row">
        {locked ? (
          <>
            {tapLocks ? sendBtn : cancelBtn}
            <span className="voice-call-rec-time" role="timer" aria-label="Recording">
              <LockIcon />
              {formatElapsed(lockedSec)} / {formatElapsed(lockLimitSec)}
            </span>
          </>
        ) : push ? (
          <>
            <button
              key="ptt-hold"
              ref={pttBtnRef}
              type="button"
              className={`voice-call-chip voice-call-chip-${chip} is-ptt${holding ? ' is-held' : ''}`}
              aria-pressed={holding}
              aria-label={pttLabel}
              title={pttLabel}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                pressYRef.current = e.clientY;
                setTapLocks(e.pointerType === 'mouse');
                onPttDown?.();
              }}
              onPointerMove={(e) => {
                // Touch and pen only: a mouse locks with a quick click instead.
                if (holding && e.pointerType !== 'mouse' && swipedToLock(pressYRef.current, e.clientY)) {
                  if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  onPttLock?.();
                }
              }}
              onPointerUp={(e) => onPttUp?.(e.pointerType === 'mouse')}
              onPointerCancel={() => onPttUp?.()}
              onContextMenu={(e) => e.preventDefault()}
              onKeyDown={(e) => {
                if (e.key !== ' ' && e.key !== 'Spacebar') return;
                e.preventDefault();
                if (e.repeat) return;
                setTapLocks(true);
                onPttDown?.();
              }}
              onKeyUp={(e) => {
                if (e.key !== ' ' && e.key !== 'Spacebar') return;
                e.preventDefault();
                onPttUp?.(true);
              }}
            >
              {holding && !tapLocks && <ChevronUpIcon />}
              <MicIcon filled={holding} />
            </button>
            {showPushStatusChip && (
              <span className={`voice-call-chip voice-call-chip-${chip}`}>
                {chipText}
              </span>
            )}
          </>
        ) : (
          <span className={`voice-call-chip voice-call-chip-${chip}`}>
            {chipText}
          </span>
        )}
        {push && holding && !locked && (
          <span className="voice-call-lock-hint">
            <LockIcon />
            Slide up to lock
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
        {locked ? (
          tapLocks ? cancelBtn : sendBtn
        ) : (
          <>
            <button
              key="ptt-mode"
              type="button"
              className={`voice-call-btn${push ? ' is-on' : ''}`}
              onClick={onToggleInputMode}
              aria-pressed={push}
              title={push ? 'Switch to hands-free' : 'Switch to push to talk'}
            >
              {push ? 'Push' : 'Auto'}
            </button>
            <button
              key="ptt-mute"
              type="button"
              className={`voice-call-btn${muted ? ' is-on' : ''}`}
              onClick={onMute}
              aria-pressed={muted}
              title={muted ? 'Unmute' : 'Mute'}
            >
              {muted ? 'Unmute' : 'Mute'}
            </button>
            {mics.length > 1 && (
              // Icon only, to fit the row: the invisible select on top opens the native device list.
              <span key="mic" className="voice-call-btn voice-call-mic" title="Audio device">
                <SpeakerIcon />
                <select value={micId} onChange={(e) => onSelectMic?.(e.target.value)} aria-label="Audio device">
                  {mics.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
              </span>
            )}
            <button
              key="ptt-hangup"
              type="button"
              className="voice-call-btn voice-call-hangup"
              onClick={onHangup}
              title="Hang up"
            >
              Hang up
            </button>
          </>
        )}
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
          onKeyDown={(e) => handleContainerArrowNav(e, { horizontalOnly: true })}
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
