import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentStatus, BtwUpdatedFrame, NormalisedEvent, TtsProvider, VoiceCallInputMode, VoiceCallSettings } from '@tierwyn/shared';
import { VOICE_CALL_DEFAULTS, VOICE_CALL_ONSET_RATIO, voiceCallName } from '@tierwyn/shared';
import { api, ApiError } from './api.js';
import { micToReopen, switchMic } from './voiceCall/micSwitch.js';
import { createVad, type Vad, type VadEvent, type VadOnset } from './voiceCall/vad.js';
import { SERVER_LOST, sendWithReconnect } from './voiceCall/reconnect.js';
import { SampleRing } from './voiceCall/ringBuffer.js';
import { sliceAndEncodeWav } from './voiceCall/wav.js';
import { createTtsQueue, type TtsQueue } from './voiceCall/ttsQueue.js';
import { readNdjson, type VoiceCallNdjson } from './voiceCall/ndjson.js';
import { interactionRequestId, interactionToolName, lastPendingInteraction } from './voiceCall/sendDecision.js';
import type { VoiceTurnKind } from './voiceCall/turnGate.js';
import { captionAfterPrefix, prefixAtDispatch, type DrainNext } from './voiceCall/turnQueue.js';
import { startTurnWatchdog } from './voiceCall/turnWatchdog.js';
import { deriveChip } from './voiceCall/chip.js';
import { wrapForwardedText } from './voiceCall/reading.js';
import { createCallLine, discardRecording, endLine, forwardRoute, ignoreHeard, settleLine, startSegment, type CallLine } from './voiceCall/callLine.js';
import {
  answerHeld,
  holdLine,
  loadCalls,
  pickupFor,
  planCallPress,
  saveCalls,
  stepHeldCalls,
  type HeldCall,
} from './voiceCall/heldCalls.js';
import { isCallRunning } from './voiceCall/callRunning.js';
import {
  announcementText,
  announceChime,
  canAnnounce,
  nextAnnouncement,
  replyGuarded,
  settleAnnouncement,
} from './voiceCall/announce.js';
import { cursorAfterReport, IDLE_TURN_WATCH, stepTurnWatch } from './voiceCall/turnWatch.js';
import { clampSendDelayMs } from './voiceCall/sendWindow.js';
import {
  beginPtt,
  SPEECH_HISTORY_MS,
  endPtt,
  hasSpeech,
  isActivateTarget,
  isTypingTarget,
  pttAction,
  pttRelease,
  spaceStartsPtt,
  stepRecording,
  type PttHold,
} from './voiceCall/pushToTalk.js';
import { VOICE_CALL_WORKLET_NAME, VOICE_CALL_WORKLET_SOURCE, voiceCallSupported } from './voiceCall/captureWorklet.js';

export type VoiceCallChip =
  | 'listening'
  | 'hearing'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'agent';

export type VoiceCallCaptionKind = 'you' | 'voice' | 'sent' | 'queued' | 'ignored';

export interface VoiceCallCaption {
  id: number;
  kind: VoiceCallCaptionKind;
  text: string;
  /** Spoken in this push-to-talk recording, which may still be cancelled. */
  rec?: number;
}

export interface SendFromCallResult {
  forwarded: boolean;
  queued?: boolean;
  note?: string;
}

export interface UseVoiceCallOpts {
  conversationId: string | undefined;
  agentStatus: AgentStatus;
  /** Per-conversation turn status so the call reports as soon as its turn ends (even for hold-open adapters and when viewing another chat). */
  conversationStatuses?: Record<string, AgentStatus>;
  /** False while the socket is down or not yet resynced: statuses are unknown, not idle. */
  statusesSynced: boolean;
  /** Real-time running conversation IDs (fallback when conversationStatuses is omitted). */
  activeConversationIds?: string[];
  events: NormalisedEvent[];
  sendFromCall: (text: string, reading?: string, readOnly?: boolean) => SendFromCallResult;
  ttsProvider: TtsProvider;
  onNotice: (text: string) => void;
  projectNameFor: (conversationId: string) => string | undefined;
}

export interface UseVoiceCallResult {
  supported: boolean;
  active: boolean;
  callConversationId: string | null;
  starting: boolean;
  chip: VoiceCallChip;
  level: number;
  muted: boolean;
  captions: VoiceCallCaption[];
  error: string | null;
  agentElapsedSec: number;
  callTitle: string;
  held: HeldCall[];
  pressCall: (target: { conversationId: string; title: string }) => void;
  hangup: () => void;
  hangupHeld: (callId: string) => void;
  renameCall: (conversationId: string, title: string) => void;
  dropCalls: (conversationIds: string[]) => void;
  toggleMute: () => void;
  /** Microphones to choose from, and the one in use. */
  mics: { id: string; label: string }[];
  micId: string;
  selectMic: (deviceId: string) => void;
  pendingSend: string | null;
  cancelPendingSend: () => void;
  inputMode: VoiceCallInputMode;
  holding: boolean;
  /** Seconds recorded while locked (swiped up or clicked); null when not locked. */
  lockedSec: number | null;
  /** Length at which a locked recording sends itself. */
  lockLimitSec: number;
  toggleInputMode: () => void;
  pttDown: () => void;
  /** `tapLocks`: a release this quick locks the recording (mouse and keyboard). */
  pttUp: (tapLocks?: boolean) => void;
  pttLock: () => void;
  pttSend: () => void;
  pttCancel: () => void;
  onBtwUpdated: (frame: BtwUpdatedFrame) => void;
}

const CALL_LIMIT_NOTICE = 'Three calls are open. Hang up one, then press Call again.';
const RING_SECONDS = 65;
const MAX_CAPTIONS = 6;
/** Skip hold=1 when the pending W prefix is already this long. */
const PREFIX_HOLD_MAX_CHARS = 2500;
/** Minimum silence gap between spoken voice lines before a mid-turn progress update. */
const PROGRESS_GAP_MS = 90_000;
const PROGRESS_CHECK_MS = 15_000;

export function useVoiceCall(opts: UseVoiceCallOpts): UseVoiceCallResult {
  const supported = voiceCallSupported();
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [chip, setChip] = useState<VoiceCallChip>('listening');
  const [level, setLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [mics, setMics] = useState<{ id: string; label: string }[]>([]);
  const [micId, setMicId] = useState('');
  const [captions, setCaptions] = useState<VoiceCallCaption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [agentElapsedSec, setAgentElapsedSec] = useState(0);
  const [ttsPlaying, setTtsPlaying] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const [inputMode, setInputModeState] = useState<VoiceCallInputMode>('auto');
  const [holding, setHolding] = useState(false);
  const [lockLimitSec, setLockLimitSec] = useState(VOICE_CALL_DEFAULTS.lockRecordLimitSec);
  const [lockedSec, setLockedSec] = useState<number | null>(null);
  const [callConversationId, setCallConversationId] = useState<string | null>(null);
  const [callTitle, setCallTitle] = useState('');
  const loadedCalls = useRef((() => {
    try { return loadCalls(window.sessionStorage); } catch { return { held: [] as HeldCall[], rejoin: null }; }
  })());
  const [held, setHeld] = useState<HeldCall[]>(loadedCalls.current.held);

  const lineRef = useRef<CallLine | null>(null);
  const heldRef = useRef<HeldCall[]>(loadedCalls.current.held);
  const heldLinesRef = useRef(new Map<string, CallLine>());
  const rejoinRef = useRef<string | null>(loadedCalls.current.rejoin);
  const convRef = useRef<string | undefined>(opts.conversationId);
  convRef.current = opts.conversationId;
  const eventsRef = useRef<NormalisedEvent[]>(opts.events);
  eventsRef.current = opts.events;
  const vadRef = useRef<Vad | null>(null);
  const ringRef = useRef<SampleRing | null>(null);
  const ttsRef = useRef<TtsQueue | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const switchingMicRef = useRef(false);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const settingsRef = useRef<VoiceCallSettings>(VOICE_CALL_DEFAULTS);
  const bargeInRef = useRef(true);
  const sendRef = useRef(opts.sendFromCall);
  sendRef.current = opts.sendFromCall;
  const noticeRef = useRef(opts.onNotice);
  noticeRef.current = opts.onNotice;
  const captionSeq = useRef(0);
  const sampleRateRef = useRef(48000);
  const activeRef = useRef(false);
  const mutedRef = useRef(false);
  const thinkingRef = useRef(false);
  const handleVadRef = useRef<(e: VadEvent) => void>(() => {});
  const tickRecordingRef = useRef<(t: number) => void>(() => {});
  const startingRef = useRef(false);
  const startAbortRef = useRef<AbortController | null>(null);
  const lastLevelRef = useRef(0);
  const lastLevelTsRef = useRef(0);
  const hangupRef = useRef<(opts?: { skipEnd?: boolean }) => void>(() => {});
  const inputModeRef = useRef<VoiceCallInputMode>('auto');
  const lastAudioTRef = useRef<number | null>(null);
  const pttHoldRef = useRef<PttHold | null>(null);
  const announcingRef = useRef<{ conversationId: string; at: number } | null>(null);
  const announceEndedAtRef = useRef<number | null>(null);
  const speechGuardRef = useRef(false);
  /** Onsets since the last posted clip; more than one means earlier ones cut TTS but were too short to post. */
  const onsetsRef = useRef<VadOnset[]>([]);
  const lastSoundAtRef = useRef(Date.now());
  const hearingRef = useRef(false);
  const wantedMicRef = useRef('');
  /** A muted mic was already reopened once; cleared when it is heard, picked or the devices change. */
  const muteRetriedRef = useRef(false);
  const micIdsRef = useRef<string[]>([]);
  const queuedMicRef = useRef<string | null>(null);
  const openMicRef = useRef<(deviceId: string) => Promise<void>>(async () => {});
  const watchTrackRef = useRef<(stream: MediaStream) => void>(() => {});
  const statusesSyncedRef = useRef(opts.statusesSynced);
  statusesSyncedRef.current = opts.statusesSynced;
  const projectNameForRef = useRef(opts.projectNameFor);
  projectNameForRef.current = opts.projectNameFor;
  const tryAnnounceRef = useRef<() => void>(() => {});

  const persistCalls = () => {
    const line = lineRef.current;
    try {
      saveCalls(
        window.sessionStorage,
        line ? { callId: line.callId, conversationId: line.conversationId, title: line.title } : null,
        heldRef.current,
      );
    } catch { /* ignore */ }
  };

  const updateHeld = (next: HeldCall[]) => {
    heldRef.current = next;
    setHeld(next);
    persistCalls();
  };

  const markHeldError = (line: CallLine, message: string) => {
    setError(message);
    updateHeld(heldRef.current.map((r) => (
      r.conversationId === line.conversationId ? { ...r, fact: 'error' as const } : r
    )));
  };

  const addCaption = (line: CallLine, kind: VoiceCallCaptionKind, text: string, rec?: number) => {
    const id = ++captionSeq.current;
    const next = [...line.captions, { id, kind, text, ...(rec != null ? { rec } : {}) }].slice(-MAX_CAPTIONS);
    line.captions = next;
    if (lineRef.current === line) setCaptions(next);
  };

  const speak = (line: CallLine, text: string) => {
    const t = text.trim();
    if (!t || line.ended) return;
    line.lastSpokenAt = Date.now();
    if (lineRef.current === line) {
      const tts = ttsRef.current;
      if (tts) {
        line.speaking += 1;
        tts.enqueue(t, {
          onEnd: () => {
            line.speaking = Math.max(0, line.speaking - 1);
          },
        });
      }
    } else if (line.turnQueue.inFlightKind === 'report') {
      updateHeld(heldRef.current.map((r) => (
        r.conversationId === line.conversationId ? { ...r, replay: true } : r
      )));
    }
    addCaption(line, 'voice', t);
  };

  type PostTurnInit =
    | { kind: 'hello' | 'report' | 'progress' }
    | { kind: 'flush'; prefix: string }
    | { kind: 'btw'; btwId: string }
    | { audio: Blob; durationSec?: number; hold?: boolean; releaseSend?: boolean; guard?: boolean; rec?: number; mic?: string };
  const postTurnRef = useRef<(line: CallLine, init: PostTurnInit) => Promise<void>>(async () => {});

  const drainNext = (line: CallLine, next: DrainNext<Blob> | null) => {
    if (next?.kind === 'utterance') {
      void postTurnRef.current(line, {
        audio: next.item.audio,
        durationSec: next.item.durationSec,
        hold: next.item.hold,
        releaseSend: next.item.releaseSend,
        guard: next.item.guard,
        rec: next.item.rec,
        mic: next.item.mic,
      });
      return;
    }
    if (next?.kind === 'report') {
      void postTurnRef.current(line, { kind: 'report' });
      return;
    }
    if (next?.kind === 'btw') {
      void postTurnRef.current(line, { kind: 'btw', btwId: next.btwId });
      return;
    }
    if (!line.turnQueue.inFlightKind && lineRef.current === line) {
      thinkingRef.current = false;
      setThinking(false);
    }
  };

  const abortTurn = (line: CallLine) => {
    // Barge-in silences the reply; it never throws away words still being transcribed.
    if (line.turnQueue.holdsSpeech) return;
    line.abort?.abort();
    line.abort = null;
    if (lineRef.current === line) {
      thinkingRef.current = false;
      setThinking(false);
    }
    drainNext(line, line.turnQueue.abort({ drain: true }));
  };

  const teardownMedia = useCallback(() => {
    workletRef.current?.disconnect();
    workletRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void ctxRef.current?.close();
    ctxRef.current = null;
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    ringRef.current?.reset();
    vadRef.current?.reset();
  }, []);

  const hangup = useCallback((opts?: { skipEnd?: boolean }) => {
    startAbortRef.current?.abort();
    startAbortRef.current = null;
    startingRef.current = false;
    setStarting(false);
    const line = lineRef.current;
    lineRef.current = null;
    const id = line?.callId;
    if (line) endLine(line);
    setCallConversationId(null);
    setCallTitle('');
    persistCalls();
    activeRef.current = false;
    ttsRef.current?.stop();
    ttsRef.current = null;
    teardownMedia();
    setActive(false);
    setMuted(false);
    mutedRef.current = false;
    hearingRef.current = false;
    setHearing(false);
    announcingRef.current = null;
    announceEndedAtRef.current = null;
    setThinking(false);
    thinkingRef.current = false;
    setTtsPlaying(false);
    setCaptions([]);
    setChip('listening');
    setAgentElapsedSec(0);
    setPendingSend(null);
    pttHoldRef.current = null;
    setHolding(false);
    setLockedSec(null);
    if (id && !opts?.skipEnd) {
      void api.endVoiceCall(id).catch(() => {});
    }
  }, [teardownMedia]);

  hangupRef.current = hangup;

  /** Judge the held words if nothing more is said. */
  const armFlush = (line: CallLine) => {
    const attached = () => lineRef.current === line;
    line.flushTimer.arm({
      prefix: line.prefix,
      silenceMs: settingsRef.current.silenceMs,
      // Still talking, or a turn is running: the next utterance normally takes the
      // prefix with it. Keep waiting in case it comes back empty.
      busy: () => !line.ended && (Boolean(line.turnQueue.inFlightKind)
        || (attached() && (pttHoldRef.current != null
          || (inputModeRef.current === 'auto' && (vadRef.current?.getState() ?? 'idle') !== 'idle')))),
      onFire: (prefix) => {
        if (line.ended) return;
        const live = line.prefix.trim() || prefix;
        if (!live.trim()) return;
        void postTurnRef.current(line, { kind: 'flush', prefix: live });
      },
    });
  };

  /** The last clip had nothing in it: send the words already held. False if there are none. */
  const flushHeld = (line: CallLine): boolean => {
    // A segment still being transcribed arms the flush timer when it lands.
    if (line.inFlightRec != null) return true;
    if (!line.prefix.trim()) return false;
    if (line.turnQueue.inFlightKind) armFlush(line);
    else void postTurnRef.current(line, { kind: 'flush', prefix: line.prefix });
    return true;
  };

  /** The server restarted and forgot this call: open it again under a new id. */
  const reopenLine = async (line: CallLine) => {
    const keep = [lineRef.current, ...heldRef.current]
      .filter((c) => c != null && c.conversationId !== line.conversationId)
      .map((c) => c!.callId);
    const started = await api.startVoiceCall(line.conversationId, { keep });
    if (line.ended) {
      void api.endVoiceCall(started.callId).catch(() => {});
      return;
    }
    line.callId = started.callId;
    updateHeld(heldRef.current.map((r) => (
      r.conversationId === line.conversationId ? { ...r, callId: started.callId } : r
    )));
  };

  const postTurn = async (line: CallLine, init: PostTurnInit) => {
    if (line.ended) return;
    if (!line.callId) return;
    const attached = () => lineRef.current === line;
    const kind: VoiceTurnKind = 'audio' in init ? 'utterance' : init.kind;
    const { action, token } = line.turnQueue.offer(kind, attached() && Boolean(ttsRef.current?.playing) && line.speaking > 0);
    if (action === 'skip') return;
    if (action === 'queue') {
      if (kind === 'report') line.turnQueue.enqueueReport();
      else if ('kind' in init && init.kind === 'btw') line.turnQueue.enqueueBtw(init.btwId);
      else if ('audio' in init) {
        line.turnQueue.enqueueAudio({
          audio: init.audio,
          durationSec: init.durationSec,
          hold: init.hold,
          releaseSend: init.releaseSend,
          guard: init.guard,
          rec: init.rec,
          mic: init.mic,
        });
      }
      return;
    }
    if (token == null) return;
    // offer('barge') already invalidated in-flight and began this turn.
    if (action === 'barge') {
      line.abort?.abort();
      line.abort = null;
    }

    const ac = new AbortController();
    line.abort = ac;
    if (attached()) {
      thinkingRef.current = true;
      setThinking(true);
    }
    const rec = 'audio' in init ? init.rec : undefined;
    if (rec != null) startSegment(line, rec);
    else line.inFlightRec = undefined;
    const watchdog = startTurnWatchdog(ac);
    let sentPrefix: string | undefined;
    let sentFlush = false;
    let nameNext = false;
    const guard = 'audio' in init
      ? Boolean(init.guard || line.guardNext)
      : init.kind === 'flush'
        ? Boolean(line.guardNext)
        : false;
    try {
      let send: () => Promise<Response>;
      if ('audio' in init) {
        const fd = new FormData();
        fd.append('audio', init.audio, 'utterance.wav');
        const prefix = prefixAtDispatch(line.prefix);
        sentPrefix = prefix;
        if (prefix) fd.append('prefix', prefix);
        if (init.durationSec != null && Number.isFinite(init.durationSec)) {
          fd.append('durationSec', String(init.durationSec));
        }
        if (init.hold) fd.append('hold', '1');
        if (line.sendWindow.pending) fd.append('pendingSend', '1');
        if (guard) fd.append('guard', '1');
        if (init.mic) fd.append('mic', init.mic);
        send = () => api.voiceCallTurn(line.callId, fd, ac.signal);
      } else if (init.kind === 'flush') {
        sentFlush = true;
        sentPrefix = init.prefix;
        send = () => api.voiceCallTurn(line.callId, {
          kind: 'flush',
          prefix: init.prefix,
          ...(line.sendWindow.pending ? { pendingSend: true } : {}),
          ...(guard ? { guard: true } : {}),
        }, ac.signal);
      } else if (init.kind === 'btw') {
        send = () => api.voiceCallTurn(line.callId, { kind: 'btw', btwId: init.btwId }, ac.signal);
      } else if (init.kind === 'report') {
        const pickup = line.pickup;
        line.pickup = null;
        nameNext = line.nameNext;
        line.nameNext = false;
        send = () => api.voiceCallTurn(line.callId, pickup ? { kind: 'report', ...pickup } : { kind: 'report' }, ac.signal);
      } else {
        send = () => api.voiceCallTurn(line.callId, { kind: init.kind }, ac.signal);
      }
      let lost = false;
      const res = await sendWithReconnect({
        send: () => { watchdog.touch(); return send(); },
        reopen: () => reopenLine(line),
        onLost: () => {
          lost = true;
          if (attached()) setError(SERVER_LOST);
        },
        signal: ac.signal,
      });
      if (lost && attached()) setError(null);
      if (line.ended) return;
      if (res.status === 404) {
        if (attached()) hangupRef.current({ skipEnd: true });
        else {
          updateHeld(heldRef.current.map((r) => (
            r.conversationId === line.conversationId ? { ...r, fact: 'error' as const } : r
          )));
        }
        return;
      }
      if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        if (attached()) setError(msg.slice(0, 200) || `turn ${res.status}`);
        return;
      }
      let heard = '';
      let forwarded = false;
      let waited = false;
      let said: string[] = [];
      for await (const nd of readNdjson<VoiceCallNdjson>(res)) {
        if (line.ended || ac.signal.aborted) break;
        watchdog.touch();
        if (nd.t === 'dropped') return;
        if (nd.t === 'error') {
          if (attached()) setError(nd.message);
          return;
        }
        if (nd.t === 'heard') {
          heard = nd.text;
          if (attached()) setError(null);
          const fresh = captionAfterPrefix(nd.text, sentPrefix, sentFlush);
          if (fresh) addCaption(line, 'you', fresh, rec);
        }
        if (nd.t === 'decision') {
          if (nd.ignored) {
            // Noise: say nothing, and leave held words, a pending confirm and the guard as they were.
            ignoreHeard(line, sentFlush);
            if (attached()) setCaptions(line.captions);
            return;
          }
          line.turnQueue.markDecided(token);
          waited = !!nd.wait;
          line.guardNext = guard && Boolean(nd.wait || nd.confirm);
          line.confirming = nd.confirm === true;
          if (nd.confirm && !attached()) markHeldError(line, `Not sent to "${line.title}": it needed a confirmation`);
          if (nd.wait) {
            // Server already concatenates the previous prefix into `heard`.
            line.prefix = heard;
            if (!attached()) return;
            armFlush(line);
            return;
          }
          line.prefix = '';
          line.flushTimer.cancel();
          if (nd.cancelSend) {
            line.sendWindow.cancel();
            if (attached()) setPendingSend(null);
          }
          if (nd.btwId) {
            line.pendingBtw.add(nd.btwId);
          }
          if (nd.forward && nd.text.trim()) {
            forwarded = true;
            const delay = attached() ? clampSendDelayMs(settingsRef.current.sendDelayMs) : 0;
            line.sendWindow.arm({
              text: nd.text,
              reading: nd.reading,
              readOnly: nd.readOnly,
              delayMs: delay,
              onSend: (pending) => {
                if (line.ended) return;
                if (attached()) setPendingSend(null);
                const report = (result: SendFromCallResult) => {
                  if (result.note) speak(line, result.note);
                  if (result.forwarded) addCaption(line, result.queued ? 'queued' : 'sent', pending.text);
                };
                const route = forwardRoute(line, convRef.current);
                if (route.via === 'server') {
                  api.voiceCallSend(route.callId, wrapForwardedText(pending.text, pending.reading), pending.readOnly)
                    .then((result) => {
                      if (!attached() && !result.forwarded) {
                        markHeldError(line, `Not sent to "${line.title}": ${result.note ?? 'not forwarded'}`);
                        return;
                      }
                      report(result);
                    }, (err) => {
                      if (!attached()) {
                        const text = err instanceof Error ? err.message : String(err);
                        markHeldError(line, `Not sent to "${line.title}": ${text}`);
                        return;
                      }
                      speak(line, 'Not sent. Something went wrong.');
                    });
                  return;
                }
                report(sendRef.current(pending.text, pending.reading, pending.readOnly));
              },
            });
            if (delay > 0 && attached()) setPendingSend(nd.text);
          }
        }
        if (nd.t === 'say' && nd.text.trim()) {
          said.push(nd.text);
          speak(line, nameNext && said.length === 1 ? `${voiceCallName(line.title)}. ${nd.text}` : nd.text);
        }
        if (nd.t === 'done') {
          if ('kind' in init && init.kind === 'btw') line.pendingBtw.delete(init.btwId);
          break;
        }
      }
      void heard;
      void forwarded;
      void waited;
      void said;
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      // The reply broke off midway: part of it may have been acted on, so do not send it again.
      if (attached()) setError(err instanceof TypeError ? 'Connection lost during the reply. Please say that again.' : err instanceof Error ? err.message : String(err));
    } finally {
      watchdog.stop();
      if (watchdog.stalled && attached()) setError('No reply from the voice assistant. Please say that again.');
      if (line.abort === ac) {
        line.abort = null;
        line.inFlightRec = undefined;
      }
      // A held send (operator spoke during the window) is decided by this
      // utterance: cancelSend already cancelled it, anything else releases it.
      if ('audio' in init && init.releaseSend) line.sendWindow.flush();
      drainNext(line, line.turnQueue.finish(token));
      if (lineRef.current !== line) {
        settleLine(line, (prefix) => {
          void postTurnRef.current(line, { kind: 'flush', prefix });
        });
      }
    }
  };

  postTurnRef.current = postTurn;

  const postSlice = (startT: number, endT: number, hold: boolean, rec?: number) => {
    const line = lineRef.current;
    if (!line || line.ended) return;
    // A capped (hold) segment keeps the send held for the continuation.
    const releaseSend = !hold && line.sendHeld;
    if (releaseSend) line.sendHeld = false;
    const ring = ringRef.current;
    const samples = ring ? ring.slice(startT, endT) : null;
    if (!samples || samples.length < 1600) { // < ~100 ms at 16 kHz after downsample; VAD already gated
      if (releaseSend) line.sendWindow.flush();
      if (inputModeRef.current === 'push' && rec == null) flushHeld(line);
      return;
    }
    if (inputModeRef.current === 'push'
      && !hasSpeech(samples, ring!.slice(startT - SPEECH_HISTORY_MS, startT), sampleRateRef.current)) {
      if (releaseSend) line.sendWindow.flush();
      // A quiet minute inside a recording is skipped, not reported.
      if (rec == null && !flushHeld(line)) setError('No speech heard. Talk while it is recording, or check your microphone.');
      return;
    }
    const wav = sliceAndEncodeWav(samples, sampleRateRef.current);
    const durationSec = samples.length / sampleRateRef.current;
    const mic = inputModeRef.current === 'auto'
      ? JSON.stringify({
        clipRms: Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length),
        endFloor: vadRef.current?.getFloor(),
        onsets: onsetsRef.current,
      })
      : undefined;
    onsetsRef.current = [];
    void postTurn(line, {
      mic,
      audio: wav,
      durationSec,
      hold,
      ...(releaseSend ? { releaseSend: true } : {}),
      ...(speechGuardRef.current ? { guard: true } : {}),
      ...(rec != null ? { rec } : {}),
    });
  };

  const markSpeechStart = (line: CallLine) => {
    speechGuardRef.current = replyGuarded({
      announcing: Boolean(announcingRef.current && ttsRef.current?.playing),
      endedAt: announceEndedAtRef.current,
      now: Date.now(),
    });
    if (announcingRef.current && !ttsRef.current?.playing && line.speaking === 0) {
      ttsRef.current?.stop();
    }
  };

  const handleVad = (e: VadEvent) => {
    const line = lineRef.current;
    if (!line || line.ended) return;
    if (e.type === 'utteranceStart') {
      onsetsRef.current = [...onsetsRef.current, e.onset].slice(-8);
      if (line.sendWindow.pause()) line.sendHeld = true;
      markSpeechStart(line);
      const playing = ttsRef.current?.playing;
      if (playing && !bargeInRef.current) return;
      if (playing) {
        const talking = line.speaking > 0;
        ttsRef.current?.stop();
        if (talking) abortTurn(line);
      }
      hearingRef.current = true;
      setHearing(true);
      return;
    }
    if (e.type === 'resumed') {
      hearingRef.current = true;
      setHearing(true);
      return;
    }
    if (e.type === 'utteranceEnd') {
      lastSoundAtRef.current = Date.now();
      if (!e.capped) {
        hearingRef.current = false;
        setHearing(false);
      }
      const hold = Boolean(e.capped) && line.prefix.length <= PREFIX_HOLD_MAX_CHARS;
      postSlice(e.startT, e.endT, hold);
    }
  };

  handleVadRef.current = handleVad;

  const finishPtt = (endT: number | null) => {
    const line = lineRef.current;
    const hold = pttHoldRef.current;
    pttHoldRef.current = null;
    setHolding(false);
    setLockedSec(null);
    hearingRef.current = false;
    setHearing(false);
    lastSoundAtRef.current = Date.now();
    const seg = endT == null ? null : endPtt(hold, endT);
    if (hold && line && endT == null) {
      const next = discardRecording(line, hold.pressT);
      setCaptions(line.captions);
      drainNext(line, next);
    }
    if (!seg) {
      if (hold && line?.prefix.trim()) armFlush(line);
      if (line && line.sendHeld) { line.sendHeld = false; line.sendWindow.flush(); }
      return;
    }
    postSlice(seg.startT, seg.endT, false);
  };

  const pttDown = useCallback(() => {
    const line = lineRef.current;
    if (!line || line.ended) return;
    if (!activeRef.current || mutedRef.current || inputModeRef.current !== 'push') return;
    if (pttHoldRef.current) return;
    const t = lastAudioTRef.current;
    if (t == null) return;
    const started = beginPtt(t);
    if (!started) return;
    pttHoldRef.current = started;
    setError(null);
    line.flushTimer.cancel();
    if (line.sendWindow.pause()) line.sendHeld = true;
    markSpeechStart(line);
    if (ttsRef.current?.playing) {
      const talking = line.speaking > 0;
      ttsRef.current.stop();
      if (talking) abortTurn(line);
    }
    hearingRef.current = true;
    setHearing(true);
    setHolding(true);
  }, []);

  const pttLock = useCallback(() => {
    const hold = pttHoldRef.current;
    if (!hold || pttAction(hold, 'lock') !== 'lock') return;
    pttHoldRef.current = { ...hold, locked: true };
    setLockedSec(Math.floor(((lastAudioTRef.current ?? hold.pressT) - hold.pressT) / 1000));
  }, []);

  const pttUp = useCallback((tapLocks = false) => {
    const act = pttRelease(pttHoldRef.current, lastAudioTRef.current, tapLocks);
    if (act === 'lock') pttLock();
    if (act === 'send') finishPtt(lastAudioTRef.current);
  }, [finishPtt, pttLock]);

  const pttSend = useCallback(() => {
    if (pttAction(pttHoldRef.current, 'send') === 'send') finishPtt(lastAudioTRef.current);
  }, [finishPtt]);

  const pttCancel = useCallback(() => {
    if (pttAction(pttHoldRef.current, 'cancel') === 'discard') finishPtt(null);
  }, [finishPtt]);

  /** Runs on the audio clock, so a throttled or busy page cannot overrun the ring. */
  const tickRecording = (t: number) => {
    const hold = pttHoldRef.current;
    if (!hold) return;
    if (hold.locked) setLockedSec(Math.floor((t - hold.pressT) / 1000));
    const act = stepRecording(hold, t, lockLimitSec);
    if (act === 'send') finishPtt(t);
    if (act !== 'segment') return;
    const seg = endPtt(hold, t);
    pttHoldRef.current = { ...hold, segT: t };
    // Always held, whatever the prefix length: a recording is one turn.
    if (seg) postSlice(seg.startT, seg.endT, true, hold.pressT);
  };
  tickRecordingRef.current = tickRecording;

  const toggleInputMode = useCallback(() => {
    const next: VoiceCallInputMode = inputModeRef.current === 'push' ? 'auto' : 'push';
    if (inputModeRef.current === 'push' && pttHoldRef.current) {
      finishPtt(lastAudioTRef.current);
    }
    inputModeRef.current = next;
    setInputModeState(next);
    settingsRef.current = { ...settingsRef.current, inputMode: next };
    void api.updateVoiceSettings({ call: { inputMode: next } }).catch(() => {});
  }, [finishPtt]);

  const holdCurrent = useCallback(() => {
    finishPtt(lastAudioTRef.current);
    vadRef.current?.reset();
    hearingRef.current = false;
    setHearing(false);
    const line = lineRef.current;
    if (!line || line.ended) return;
    const row = holdLine(line);
    heldLinesRef.current.set(line.conversationId, line);
    lineRef.current = null;
    updateHeld([...heldRef.current.filter((r) => r.conversationId !== line.conversationId), row]);
    setCallConversationId(null);
    setCallTitle('');
    setCaptions([]);
    setPendingSend(null);
    setThinking(false);
    thinkingRef.current = false;
    setAgentElapsedSec(0);
    activeRef.current = false;
    setActive(false);
    settleLine(line, (prefix) => {
      void postTurnRef.current(line, { kind: 'flush', prefix });
    });
    ttsRef.current?.stop();
  }, []);

  const tryAnnounce = () => {
    if (!activeRef.current) return;
    if (!heldRef.current.some((r) => r.news)) return;
    if (announcingRef.current) return;
    const row = nextAnnouncement(heldRef.current);
    if (!row?.news) return;
    const line = lineRef.current;
    const tts = ttsRef.current;
    if (!line || line.ended || !tts) return;
    const now = Date.now();
    if (!canAnnounce({
      synced: statusesSyncedRef.current,
      speaking: Boolean(tts.playing) || line.speaking > 0,
      turnInFlight: thinkingRef.current || Boolean(line.turnQueue.inFlightKind),
      vadIdle: (vadRef.current?.getState() ?? 'idle') === 'idle' && !hearingRef.current,
      pttHeld: Boolean(pttHoldRef.current),
      sendPending: Boolean(line.sendWindow.pending),
      prefix: line.prefix,
      confirming: line.confirming,
      sinceSoundMs: now - lastSoundAtRef.current,
      waitedMs: now - row.news.at,
    })) return;
    const at = row.news.at;
    const others = [
      ...heldRef.current.filter((r) => r.conversationId !== row.conversationId),
      { conversationId: line.conversationId, title: line.title },
    ];
    const text = announcementText(row, others, (id) => projectNameForRef.current(id));
    announcingRef.current = { conversationId: row.conversationId, at };
    addCaption(line, 'voice', text);
    tts.enqueue(text, {
      lead: announceChime(),
      onEnd: (r) => {
        announcingRef.current = null;
        if (r !== 'unheard') announceEndedAtRef.current = Date.now();
        updateHeld(settleAnnouncement(heldRef.current, row.conversationId, at, r));
      },
    });
  };
  tryAnnounceRef.current = tryAnnounce;

  const micConstraints = (): MediaTrackConstraints => ({
    echoCancellation: !settingsRef.current.headphones,
    noiseSuppression: true,
    autoGainControl: true,
  });

  const refreshMics = useCallback(async () => {
    const all = ((await navigator.mediaDevices.enumerateDevices?.()) ?? [])
      .filter((d) => d.kind === 'audioinput' && d.deviceId);
    setMics(all.map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` })));
    const track = streamRef.current?.getAudioTracks?.()[0];
    const current = track?.getSettings().deviceId ?? '';
    setMicId(current);
    const before = micIdsRef.current;
    micIdsRef.current = all.map((d) => d.deviceId);
    return micToReopen({
      wanted: wantedMicRef.current,
      current,
      dead: track?.readyState === 'ended',
      before,
      now: micIdsRef.current,
    });
  }, []);

  const openMic = useCallback(async (deviceId: string) => {
    const old = streamRef.current;
    const ctx = ctxRef.current;
    const node = workletRef.current;
    if (!old || !ctx || !node) return;
    if (switchingMicRef.current) {
      queuedMicRef.current = deviceId;
      return;
    }
    switchingMicRef.current = true;
    try {
      const { stream, failed } = await switchMic(
        old, deviceId, micConstraints(), (c) => navigator.mediaDevices.getUserMedia(c),
      );
      // Hung up while the mic was opening.
      if (ctxRef.current !== ctx) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      sourceRef.current?.disconnect();
      sourceRef.current = ctx.createMediaStreamSource(stream);
      sourceRef.current.connect(node);
      watchTrackRef.current(stream);
      if (ctx.state !== 'running') void ctx.resume().catch(() => {});
      resetHearing();
      setError(failed ? 'Could not switch to that device.' : null);
      await refreshMics();
    } catch {
      if (ctxRef.current === ctx) setError('Microphone lost. Pick another audio device, or hang up and call again.');
    } finally {
      switchingMicRef.current = false;
      const queued = queuedMicRef.current;
      queuedMicRef.current = null;
      if (queued != null && ctxRef.current === ctx) void openMicRef.current(queued);
    }
  }, [refreshMics]);
  openMicRef.current = openMic;

  /** The new mic has its own noise level: measure it again and drop a half-heard utterance. */
  const resetHearing = () => {
    const cut = inputModeRef.current === 'auto' && (vadRef.current?.getState() ?? 'idle') !== 'idle';
    vadRef.current?.reset();
    if (!cut) return;
    hearingRef.current = false;
    setHearing(false);
    const line = lineRef.current;
    if (!line) return;
    if (line.prefix.trim()) armFlush(line);
    if (line.sendHeld) { line.sendHeld = false; line.sendWindow.flush(); }
  };

  /** Recover from what the browser reports: `ended` (unplugged; never fired by our own stop())
   *  and `muted` (the system delivers no sound). Plain silence is not a fault: headset noise
   *  gates output exact zeros between words, and reopening the mic flips the phone's speaker. */
  const watchTrack = (stream: MediaStream) => {
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    const current = () => streamRef.current === stream;
    let shown = false;
    const checkMuted = () => {
      if (!track.muted) return;
      setTimeout(() => {
        if (!current() || !track.muted || track.readyState === 'ended') return;
        if (!muteRetriedRef.current) {
          muteRetriedRef.current = true;
          void openMicRef.current(wantedMicRef.current);
        } else if (inputModeRef.current === 'auto') {
          shown = true;
          setError('No sound from the microphone. Check it, or pick another audio device.');
        }
      }, 3000);
    };
    track.onmute = checkMuted;
    track.onunmute = () => {
      if (!current()) return;
      muteRetriedRef.current = false;
      if (shown) { shown = false; setError(null); }
    };
    track.onended = () => {
      if (current()) void openMicRef.current(wantedMicRef.current);
    };
    checkMuted();
  };
  watchTrackRef.current = watchTrack;

  useEffect(() => {
    if (!active) return;
    const md = navigator.mediaDevices;
    const onChange = async () => {
      muteRetriedRef.current = false;
      const next = await refreshMics();
      if (next != null) void openMicRef.current(next);
    };
    void onChange();
    md.addEventListener?.('devicechange', onChange);
    return () => md.removeEventListener?.('devicechange', onChange);
  }, [active, refreshMics]);

  const selectMic = useCallback((deviceId: string) => {
    wantedMicRef.current = deviceId;
    muteRetriedRef.current = false;
    void openMicRef.current(deviceId);
  }, []);

  const openMedia = async () => {
    const settings = await api.getVoiceSettings();
    const call = settings.call ?? VOICE_CALL_DEFAULTS;
    settingsRef.current = call;
    bargeInRef.current = call.bargeIn;
    setLockLimitSec(call.lockRecordLimitSec ?? VOICE_CALL_DEFAULTS.lockRecordLimitSec);
    const mode: VoiceCallInputMode = call.inputMode === 'push' ? 'push' : 'auto';
    inputModeRef.current = mode;
    setInputModeState(mode);
    lastAudioTRef.current = null;
    pttHoldRef.current = null;
    setHolding(false);
    setLockedSec(null);
    const onsetRatio = VOICE_CALL_ONSET_RATIO[call.sensitivity] ?? VOICE_CALL_ONSET_RATIO.medium;
    const vad = createVad({
      onsetRatio,
      silenceMs: call.silenceMs,
      minOnsetMs: 100,
      minVoicedMs: 400,
      preRollMs: 300,
      maxUtteranceSec: Math.min(60, call.maxUtteranceSec),
      playbackBoost: call.headphones ? 1.0 : 1.8,
      bargeInMinMs: 400,
    });
    vadRef.current = vad;
    onsetsRef.current = [];

    const stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
    streamRef.current = stream;
    const ctx = new AudioContext();
    ctxRef.current = ctx;
    wantedMicRef.current = '';
    muteRetriedRef.current = false;
    micIdsRef.current = [];
    watchTrackRef.current(stream);
    // Changing the output device can suspend the context, which would stop all capture.
    ctx.onstatechange = () => {
      if (ctxRef.current === ctx && ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => {});
    };
    sampleRateRef.current = ctx.sampleRate;
    ringRef.current = new SampleRing(RING_SECONDS, ctx.sampleRate);
    const blob = new Blob([VOICE_CALL_WORKLET_SOURCE], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    workletUrlRef.current = url;
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, VOICE_CALL_WORKLET_NAME);
    workletRef.current = node;
    node.port.onmessage = (ev: MessageEvent<{ t: number; samples: Float32Array; rms: number }>) => {
      const { t, samples, rms } = ev.data;
      lastAudioTRef.current = t;
      ringRef.current?.push(t, samples);
      tickRecordingRef.current(t);
      const nextLevel = Math.min(1, rms / 0.08);
      if (t - lastLevelTsRef.current >= 100 || Math.abs(nextLevel - lastLevelRef.current) >= 0.08) {
        lastLevelTsRef.current = t;
        lastLevelRef.current = nextLevel;
        setLevel(nextLevel);
      }
      if (!activeRef.current || mutedRef.current) return;
      if (inputModeRef.current === 'push') return;
      for (const e of vad.push({ t, rms })) {
        handleVadRef.current(e);
      }
    };
    const source = ctx.createMediaStreamSource(stream);
    sourceRef.current = source;
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
    if (ctx.state === 'suspended') await ctx.resume();

    const provider: TtsProvider = settings.tts?.provider ?? 'browser';
    const tts = createTtsQueue({ provider });
    tts.onPlayingChange = (on) => {
      setTtsPlaying(on);
      vad.setPlayback(on);
      if (!on) lastSoundAtRef.current = Date.now();
    };
    tts.onIdle = () => vad.setPlayback(false);
    tts.unlock();
    ttsRef.current = tts;
    setMuted(false);
    mutedRef.current = false;
  };

  const startCall = useCallback(async (target: { conversationId: string; title: string }) => {
    if (!supported) {
      setError('Voice call needs a microphone and AudioWorklet.');
      return;
    }
    if (startingRef.current) return;
    const row = heldRef.current.find((r) => r.conversationId === target.conversationId) ?? null;
    if (lineRef.current) holdCurrent();
    announcingRef.current = null;
    announceEndedAtRef.current = null;
    startingRef.current = true;
    setStarting(true);
    const startAc = new AbortController();
    startAbortRef.current = startAc;
    setError(null);
    try {
      if (!streamRef.current) await openMedia();
      else ttsRef.current?.unlock();
      if (startAc.signal.aborted) {
        teardownMedia();
        return;
      }
      const keep = heldRef.current
        .filter((r) => r.conversationId !== target.conversationId)
        .map((r) => r.callId);
      const started = await api.startVoiceCall(target.conversationId, { resume: row?.callId, keep });
      if (startAc.signal.aborted) {
        if (started.resumed && row) {
          const heldLine = heldLinesRef.current.get(target.conversationId);
          if (heldLine) heldLine.callId = started.callId;
          updateHeld(heldRef.current.map((r) => (
            r.conversationId === target.conversationId ? { ...r, callId: started.callId } : r
          )));
        } else {
          void api.endVoiceCall(started.callId).catch(() => {});
        }
        teardownMedia();
        ttsRef.current?.stop();
        ttsRef.current = null;
        return;
      }
      let line = heldLinesRef.current.get(target.conversationId) ?? null;
      if (line) heldLinesRef.current.delete(target.conversationId);
      else line = createCallLine({ callId: started.callId, conversationId: target.conversationId, title: target.title });
      line.callId = started.callId;
      line.title = target.title;
      line.watch = IDLE_TURN_WATCH;
      line.runningSince = null;
      line.lastSpokenMsgTs = null;
      line.spokenInteraction = null;
      if (convRef.current === target.conversationId) {
        const pending = lastPendingInteraction(eventsRef.current);
        line.spokenInteraction = pending && pending.type === 'interaction_request'
          ? (interactionRequestId(pending.payload) ?? null)
          : null;
      }
      line.lastSpokenAt = Date.now();
      line.guardNext = false;
      line.confirming = false;
      line.speaking = 0;
      lastSoundAtRef.current = Date.now();
      updateHeld(heldRef.current.filter((r) => r.conversationId !== target.conversationId));
      lineRef.current = line;
      setCallConversationId(target.conversationId);
      setCallTitle(line.title);
      setCaptions(line.captions);
      activeRef.current = true;
      setActive(true);
      persistCalls();
      if (started.resumed && row) {
        line.pickup = pickupFor(row);
        line.nameNext = true;
        for (const btwId of row.btwIds) line.pendingBtw.add(btwId);
        void postTurn(line, { kind: 'report' });
        for (const btwId of row.btwIds) void postTurn(line, { kind: 'btw', btwId });
      } else if (row && (row.fact || row.replay)) {
        // The held call was lost (e.g. a server restart): same pickup, so only unread news is spoken.
        line.pickup = pickupFor(row);
        line.nameNext = true;
        for (const btwId of row.btwIds) line.pendingBtw.add(btwId);
        void postTurn(line, { kind: 'report' });
        for (const btwId of row.btwIds) void postTurn(line, { kind: 'btw', btwId });
      } else {
        void postTurn(line, { kind: 'hello' });
      }
    } catch (err) {
      teardownMedia();
      ttsRef.current?.stop();
      ttsRef.current = null;
      if (!startAc.signal.aborted) {
        if (err instanceof ApiError && err.code === 'call_limit') noticeRef.current(CALL_LIMIT_NOTICE);
        else setError(err instanceof Error ? err.message : String(err));
      }
      setActive(false);
      activeRef.current = false;
    } finally {
      if (startAbortRef.current === startAc) startAbortRef.current = null;
      startingRef.current = false;
      setStarting(false);
    }
  }, [supported, teardownMedia, holdCurrent]);

  const hangupHeld = useCallback((callId: string) => {
    const row = heldRef.current.find((r) => r.callId === callId);
    if (!row) return;
    const heldLine = heldLinesRef.current.get(row.conversationId);
    if (heldLine) {
      endLine(heldLine);
      heldLinesRef.current.delete(row.conversationId);
    }
    updateHeld(heldRef.current.filter((r) => r.callId !== callId));
    void api.endVoiceCall(callId).catch(() => {});
  }, []);

  const renameCall = useCallback((conversationId: string, title: string) => {
    const line = lineRef.current;
    if (line && line.conversationId === conversationId) {
      line.title = title;
      setCallTitle(title);
      persistCalls();
    }
    const next = heldRef.current.map((r) => (r.conversationId === conversationId ? { ...r, title } : r));
    if (next.some((r, i) => r !== heldRef.current[i])) updateHeld(next);
  }, []);

  const dropCalls = useCallback((conversationIds: string[]) => {
    if (!conversationIds.length) return;
    const line = lineRef.current;
    if (line && conversationIds.includes(line.conversationId)) hangup();
    for (const id of conversationIds) {
      const row = heldRef.current.find((r) => r.conversationId === id);
      if (row) hangupHeld(row.callId);
    }
  }, [hangup, hangupHeld]);

  const pressCall = useCallback((target: { conversationId: string; title: string }) => {
    rejoinRef.current = null;
    const action = planCallPress({
      conversationId: target.conversationId,
      lineConversationId: lineRef.current?.conversationId ?? null,
      starting: startingRef.current,
      held: heldRef.current,
    });
    if (action === 'hangup') hangup();
    else if (action === 'full') noticeRef.current(CALL_LIMIT_NOTICE);
    else void startCall(target);
  }, [hangup, startCall]);

  const cancelPendingSend = useCallback(() => {
    const line = lineRef.current;
    if (line?.sendWindow.cancel()) setPendingSend(null);
  }, []);

  const onBtwUpdated = useCallback((frame: BtwUpdatedFrame) => {
    const line = lineRef.current;
    if (line && line.conversationId === frame.conversationId && !line.ended) {
      if (frame.status !== 'done' && frame.status !== 'error') return;
      if (!line.pendingBtw.has(frame.btwId)) return;
      void postTurnRef.current(line, { kind: 'btw', btwId: frame.btwId });
      return;
    }
    const next = answerHeld(heldRef.current, frame.btwId, Date.now());
    if (next !== heldRef.current) updateHeld(next);
  }, []);

  useEffect(() => {
    if (!active) return;
    const onDown = (e: KeyboardEvent) => {
      if (inputModeRef.current !== 'push') return;
      const el = e.target as HTMLElement | null;
      const info = {
        tagName: el?.tagName,
        isContentEditable: Boolean(el?.isContentEditable),
        role: typeof el?.getAttribute === 'function' ? el.getAttribute('role') : null,
      };
      if (!spaceStartsPtt({
        key: e.key,
        repeat: e.repeat,
        typing: isTypingTarget(info),
        activate: isActivateTarget(info),
      })) return;
      e.preventDefault();
      pttDown();
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key !== ' ' && e.key !== 'Spacebar') return;
      if (!pttHoldRef.current) return;
      e.preventDefault();
      pttUp();
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    // Not pttUp itself: the event would arrive as `tapLocks`.
    const onBlur = () => pttUp();
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [active, pttDown, pttUp]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      const next = !m;
      mutedRef.current = next;
      vadRef.current?.setMuted(next);
      if (next) {
        lineRef.current?.flushTimer.cancel();
        if (pttHoldRef.current) finishPtt(lastAudioTRef.current);
      }
      return next;
    });
  }, [finishPtt]);

  useEffect(() => {
    setChip(deriveChip({
      muted, holding, ttsPlaying, thinking, hearing, agentRunning: opts.agentStatus === 'running',
    }));
  }, [muted, holding, ttsPlaying, thinking, hearing, opts.agentStatus]);

  const callRunning = Boolean(
    active && callConversationId && isCallRunning({
      callConversationId,
      conversationStatuses: opts.conversationStatuses,
      activeConversationIds: opts.activeConversationIds,
      conversationId: opts.conversationId,
      agentStatus: opts.agentStatus,
    }),
  );

function shortPlainProseFromEvents(events: NormalisedEvent[]): string | null {
  let msg = '';
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'prompt' || e.type === 'tool_call' || e.type === 'tool_result') break;
    if (e.type === 'message' && e.sender !== 'system') {
      const chunk = String((e.payload as { chunk?: string }).chunk ?? '');
      msg = chunk + msg;
    }
  }
  const trimmed = msg.trim();
  if (!trimmed || trimmed.length > 360) return null;
  if (trimmed.includes('```') || /(^|\n)\s*(?:#{1,6}\s|[-*]\s|\d+\.\s|\|)/.test(trimmed)) return null;
  const clean = trimmed.replace(/`+/g, '').replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  // Match sentence-ending punctuation followed by whitespace or end (not dots in filenames like ReportScreen.kt).
  const sentenceEnds = clean.match(/[.!?]+(?:\s+|$)/g);
  if (sentenceEnds && sentenceEnds.length > 3) return null;
  return clean;
}

function latestFinalMsgTs(events: NormalisedEvent[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'prompt') return null;
    if (e.type === 'message' && e.sender !== 'system' && (e.payload as { final?: boolean }).final !== false) {
      return typeof e.ts === 'number' ? e.ts : null;
    }
  }
  return null;
}

  useEffect(() => {
    const line = lineRef.current;
    if (!active || !callConversationId || !line) {
      if (line) {
        line.watch = IDLE_TURN_WATCH;
        line.runningSince = null;
        line.lastSpokenMsgTs = null;
      }
      setAgentElapsedSec(0);
      return;
    }
    // Seed on first active render so we never re-speak history from before the call started.
    if (line.lastSpokenMsgTs === null && opts.conversationId === callConversationId) {
      line.lastSpokenMsgTs = latestFinalMsgTs(opts.events) ?? 0;
    }
    const { watch, edge } = stepTurnWatch(line.watch, { running: callRunning, synced: opts.statusesSynced });
    line.watch = watch;
    if (!opts.statusesSynced) return;
    if (callRunning) {
      if (edge === 'start') line.runningSince = Date.now();
    } else if (edge) {
      line.runningSince = null;
      // opts.events belongs to the chat on screen, which may not be the call's.
      const viewedTs = opts.conversationId === callConversationId ? latestFinalMsgTs(opts.events) : null;
      // After a gap the transcript is still being refetched: let the server summarise.
      if (edge === 'end' && opts.conversationId === callConversationId) {
        const direct = shortPlainProseFromEvents(opts.events);
        if (direct) {
          if (viewedTs !== null) {
            line.lastSpokenMsgTs = viewedTs;
            void api.voiceCallHeard(line.callId, viewedTs).catch(() => {});
          }
          speak(line, direct);
          return;
        }
      }
      line.lastSpokenMsgTs = cursorAfterReport(viewedTs, Date.now());
      void postTurn(line, { kind: 'report' });
    } else if (opts.conversationId === callConversationId) {
      // Catch fast pure-prose replies where callRunning === true was never observed by React.
      const ts = latestFinalMsgTs(opts.events);
      if (ts !== null && line.lastSpokenMsgTs !== null && ts > line.lastSpokenMsgTs) {
        line.lastSpokenMsgTs = ts;
        const direct = shortPlainProseFromEvents(opts.events);
        if (direct) {
          void api.voiceCallHeard(line.callId, ts).catch(() => {});
          speak(line, direct);
          return;
        }
        void postTurn(line, { kind: 'report' });
      }
    }
  }, [active, callConversationId, callRunning, opts.statusesSynced, opts.conversationId, opts.events]);

  useEffect(() => {
    const line = lineRef.current;
    if (!callRunning || !line?.runningSince) return;
    const tick = () => setAgentElapsedSec(Math.max(0, Math.round((Date.now() - (lineRef.current?.runningSince ?? Date.now())) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [callRunning, opts.statusesSynced]);

  useEffect(() => {
    if (!callRunning) return;
    const id = window.setInterval(() => {
      if (!activeRef.current) return;
      if (settingsRef.current.progressUpdates === false) return;
      const line = lineRef.current;
      if (!line || line.ended) return;
      if (ttsRef.current?.playing || thinkingRef.current || line.turnQueue.inFlightKind) return;
      if (vadRef.current?.getState() !== 'idle' || pttHoldRef.current) return;
      if (line.sendWindow.pending || line.prefix.trim()) return;
      if (Date.now() - line.lastSpokenAt < PROGRESS_GAP_MS) return;
      void postTurnRef.current(line, { kind: 'progress' });
    }, PROGRESS_CHECK_MS);
    return () => window.clearInterval(id);
  }, [callRunning]);

  useEffect(() => {
    const line = lineRef.current;
    if (!active || !line || opts.conversationId !== line.conversationId) return;
    const last = lastPendingInteraction(opts.events);
    if (!last || last.type !== 'interaction_request') return;
    const id = interactionRequestId(last.payload);
    if (!id || line.spokenInteraction === id) return;
    line.spokenInteraction = id;
    speak(line, `It needs your approval for ${interactionToolName(last.payload)}.`);
  }, [opts.events, active, speak]);

  const autoRejoinTriedRef = useRef(false);
  useEffect(() => {
    if (autoRejoinTriedRef.current || active || starting || !opts.conversationId) return;
    if (rejoinRef.current !== opts.conversationId) return;
    autoRejoinTriedRef.current = true;
    rejoinRef.current = null;
    const row = heldRef.current.find((r) => r.conversationId === opts.conversationId);
    if (!row) return;
    void startCall({ conversationId: row.conversationId, title: row.title });
  }, [opts.conversationId, active, starting, startCall]);

  useEffect(() => {
    const next = stepHeldCalls(heldRef.current, {
      statuses: opts.conversationStatuses ?? {},
      synced: opts.statusesSynced,
      now: Date.now(),
      onScreen: typeof document !== 'undefined' && document.hidden ? undefined : opts.conversationId,
    });
    if (next !== heldRef.current) updateHeld(next);
  }, [opts.conversationStatuses, opts.statusesSynced, held, opts.conversationId]);

  useEffect(() => {
    if (!active) return;
    if (!held.some((r) => r.news)) return;
    const id = window.setInterval(() => tryAnnounceRef.current(), 500);
    return () => window.clearInterval(id);
  }, [active, held]);

  // Keep the call alive when switching to another conversation; it stays bound
  // to the attached line and is still active when the operator switches back.
  // Do not sendBeacon(/end) on pagehide so a refresh doesn't kill the server-side
  // call; closed tabs are still reaped by the server idle timeout.
  useEffect(() => {
    return () => {
      if (activeRef.current || startingRef.current) hangup();
    };
  }, [hangup]);

  return {
    supported,
    active,
    callConversationId,
    callTitle,
    held,
    starting,
    chip,
    level,
    muted,
    captions,
    error,
    agentElapsedSec,
    pressCall,
    hangup,
    hangupHeld,
    renameCall,
    dropCalls,
    toggleMute,
    mics,
    micId,
    selectMic,
    pendingSend,
    cancelPendingSend,
    inputMode,
    holding,
    toggleInputMode,
    pttDown,
    pttUp,
    lockedSec,
    lockLimitSec,
    pttLock,
    pttSend,
    pttCancel,
    onBtwUpdated,
  };
}
