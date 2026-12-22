import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentStatus, BtwUpdatedFrame, NormalisedEvent, TtsProvider, VoiceCallInputMode, VoiceCallSettings } from '@tierwyn/shared';
import { VOICE_CALL_DEFAULTS, VOICE_CALL_ONSET_RATIO } from '@tierwyn/shared';
import { api } from './api.js';
import { createVad, type Vad, type VadEvent } from './voiceCall/vad.js';
import { SampleRing } from './voiceCall/ringBuffer.js';
import { sliceAndEncodeWav } from './voiceCall/wav.js';
import { createTtsQueue, type TtsQueue } from './voiceCall/ttsQueue.js';
import { readNdjson, type VoiceCallNdjson } from './voiceCall/ndjson.js';
import { interactionRequestId, interactionToolName, lastPendingInteraction } from './voiceCall/sendDecision.js';
import type { VoiceTurnKind } from './voiceCall/turnGate.js';
import { captionAfterPrefix, prefixAtDispatch, type DrainNext } from './voiceCall/turnQueue.js';
import { startTurnWatchdog } from './voiceCall/turnWatchdog.js';
import { deriveChip } from './voiceCall/chip.js';
import { resolveStart } from './voiceCall/callButton.js';
import { wrapForwardedText } from './voiceCall/reading.js';
import { createCallLine, endLine, forwardRoute, type CallLine } from './voiceCall/callLine.js';
import { isCallRunning } from './voiceCall/callRunning.js';
import { IDLE_TURN_WATCH, stepTurnWatch } from './voiceCall/turnWatch.js';
import { clampSendDelayMs } from './voiceCall/sendWindow.js';
import {
  beginPtt,
  SPEECH_HISTORY_MS,
  endPtt,
  hasSpeech,
  isActivateTarget,
  isTypingTarget,
  spaceStartsPtt,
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

export type VoiceCallCaptionKind = 'you' | 'voice' | 'sent' | 'queued';

export interface VoiceCallCaption {
  id: number;
  kind: VoiceCallCaptionKind;
  text: string;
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
  start: () => Promise<void>;
  hangup: () => void;
  toggleMute: () => void;
  pendingSend: string | null;
  cancelPendingSend: () => void;
  inputMode: VoiceCallInputMode;
  holding: boolean;
  toggleInputMode: () => void;
  pttDown: () => void;
  pttUp: () => void;
  onBtwUpdated: (frame: BtwUpdatedFrame) => void;
}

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
  const [captions, setCaptions] = useState<VoiceCallCaption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [agentElapsedSec, setAgentElapsedSec] = useState(0);
  const [ttsPlaying, setTtsPlaying] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const [inputMode, setInputModeState] = useState<VoiceCallInputMode>('auto');
  const [holding, setHolding] = useState(false);
  const [callConversationId, setCallConversationId] = useState<string | null>(null);

  const lineRef = useRef<CallLine | null>(null);
  const convRef = useRef<string | undefined>(opts.conversationId);
  convRef.current = opts.conversationId;
  const eventsRef = useRef<NormalisedEvent[]>(opts.events);
  eventsRef.current = opts.events;
  const vadRef = useRef<Vad | null>(null);
  const ringRef = useRef<SampleRing | null>(null);
  const ttsRef = useRef<TtsQueue | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const settingsRef = useRef<VoiceCallSettings>(VOICE_CALL_DEFAULTS);
  const bargeInRef = useRef(true);
  const sendRef = useRef(opts.sendFromCall);
  sendRef.current = opts.sendFromCall;
  const captionSeq = useRef(0);
  const sampleRateRef = useRef(48000);
  const activeRef = useRef(false);
  const mutedRef = useRef(false);
  const thinkingRef = useRef(false);
  const handleVadRef = useRef<(e: VadEvent) => void>(() => {});
  const startingRef = useRef(false);
  const startAbortRef = useRef<AbortController | null>(null);
  const lastLevelRef = useRef(0);
  const lastLevelTsRef = useRef(0);
  const hangupRef = useRef<() => void>(() => {});
  const inputModeRef = useRef<VoiceCallInputMode>('auto');
  const lastAudioTRef = useRef<number | null>(null);
  const pttHoldRef = useRef<PttHold | null>(null);

  const addCaption = (line: CallLine, kind: VoiceCallCaptionKind, text: string) => {
    const id = ++captionSeq.current;
    const next = [...line.captions, { id, kind, text }].slice(-MAX_CAPTIONS);
    line.captions = next;
    if (lineRef.current === line) setCaptions(next);
  };

  const speak = (line: CallLine, text: string) => {
    const t = text.trim();
    if (!t || line.ended) return;
    line.lastSpokenAt = Date.now();
    if (lineRef.current === line) ttsRef.current?.enqueue(t);
    addCaption(line, 'voice', t);
  };

  type PostTurnInit =
    | { kind: 'hello' | 'report' | 'progress' }
    | { kind: 'flush'; prefix: string }
    | { kind: 'btw'; btwId: string }
    | { audio: Blob; durationSec?: number; hold?: boolean; releaseSend?: boolean };
  const postTurnRef = useRef<(line: CallLine, init: PostTurnInit) => Promise<void>>(async () => {});

  const drainNext = (line: CallLine, next: DrainNext<Blob> | null) => {
    if (next?.kind === 'utterance') {
      void postTurnRef.current(line, { audio: next.item.audio, durationSec: next.item.durationSec, hold: next.item.hold, releaseSend: next.item.releaseSend });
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

  const hangup = useCallback(() => {
    startAbortRef.current?.abort();
    startAbortRef.current = null;
    startingRef.current = false;
    setStarting(false);
    const line = lineRef.current;
    lineRef.current = null;
    const id = line?.callId;
    if (line) endLine(line);
    setCallConversationId(null);
    try { window.sessionStorage.removeItem('tierwyn.voiceCall.active'); } catch { /* ignore */ }
    activeRef.current = false;
    ttsRef.current?.stop();
    teardownMedia();
    setActive(false);
    setMuted(false);
    mutedRef.current = false;
    setHearing(false);
    setThinking(false);
    setTtsPlaying(false);
    setCaptions([]);
    setChip('listening');
    setAgentElapsedSec(0);
    setPendingSend(null);
    pttHoldRef.current = null;
    setHolding(false);
    if (id) {
      void api.endVoiceCall(id).catch(() => {});
    }
  }, [teardownMedia]);

  hangupRef.current = hangup;

  const postTurn = async (line: CallLine, init: PostTurnInit) => {
    if (line.ended) return;
    const callId = line.callId;
    if (!callId) return;
    const attached = () => lineRef.current === line;
    const kind: VoiceTurnKind = 'audio' in init ? 'utterance' : init.kind;
    const { action, token } = line.turnQueue.offer(kind, attached() && Boolean(ttsRef.current?.playing));
    if (action === 'skip') return;
    if (action === 'queue') {
      if (kind === 'report') line.turnQueue.enqueueReport();
      else if ('kind' in init && init.kind === 'btw') line.turnQueue.enqueueBtw(init.btwId);
      else if ('audio' in init) {
        line.turnQueue.enqueueAudio({ audio: init.audio, durationSec: init.durationSec, hold: init.hold, releaseSend: init.releaseSend });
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
    const watchdog = startTurnWatchdog(ac);
    let sentPrefix: string | undefined;
    let sentFlush = false;
    try {
      let res: Response;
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
        res = await api.voiceCallTurn(callId, fd, ac.signal);
      } else if (init.kind === 'flush') {
        sentFlush = true;
        sentPrefix = init.prefix;
        res = await api.voiceCallTurn(callId, {
          kind: 'flush',
          prefix: init.prefix,
          ...(line.sendWindow.pending ? { pendingSend: true } : {}),
        }, ac.signal);
      } else if (init.kind === 'btw') {
        res = await api.voiceCallTurn(callId, { kind: 'btw', btwId: init.btwId }, ac.signal);
      } else {
        res = await api.voiceCallTurn(callId, { kind: init.kind }, ac.signal);
      }
      if (line.ended) return;
      if (res.status === 404) {
        if (attached()) hangupRef.current();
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
          if (fresh) addCaption(line, 'you', fresh);
        }
        if (nd.t === 'decision') {
          waited = !!nd.wait;
          if (nd.wait) {
            // Server already concatenates the previous prefix into `heard`.
            line.prefix = heard;
            line.flushTimer.arm({
              prefix: heard,
              silenceMs: settingsRef.current.silenceMs,
              onFire: (prefix) => {
                if (line.ended) return;
                if (line.turnQueue.inFlightKind) return;
                const live = line.prefix.trim() || prefix;
                if (!live.trim()) return;
                void postTurnRef.current(line, { kind: 'flush', prefix: live });
              },
            });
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
            const delay = clampSendDelayMs(settingsRef.current.sendDelayMs);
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
                    .then(report, () => speak(line, 'Not sent. Something went wrong.'));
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
          speak(line, nd.text);
        }
        if (nd.t === 'done') break;
      }
      void heard;
      void forwarded;
      void waited;
      void said;
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      if (attached()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      watchdog.stop();
      if (watchdog.stalled && attached()) setError('No reply from the voice assistant. Please say that again.');
      if (line.abort === ac) {
        line.abort = null;
      }
      // A held send (operator spoke during the window) is decided by this
      // utterance: cancelSend already cancelled it, anything else releases it.
      if ('audio' in init && init.releaseSend) line.sendWindow.flush();
      drainNext(line, line.turnQueue.finish(token));
    }
  };

  postTurnRef.current = postTurn;

  const postSlice = (startT: number, endT: number, hold: boolean) => {
    const line = lineRef.current;
    if (!line || line.ended) return;
    // A capped (hold) segment keeps the send held for the continuation.
    const releaseSend = !hold && line.sendHeld;
    if (releaseSend) line.sendHeld = false;
    const ring = ringRef.current;
    const samples = ring ? ring.slice(startT, endT) : null;
    if (!samples || samples.length < 1600) { // < ~100 ms at 16 kHz after downsample; VAD already gated
      if (releaseSend) line.sendWindow.flush();
      return;
    }
    if (inputModeRef.current === 'push'
      && !hasSpeech(samples, ring!.slice(startT - SPEECH_HISTORY_MS, startT), sampleRateRef.current)) {
      if (releaseSend) line.sendWindow.flush();
      setError('No speech heard. Keep holding while you talk, or check your microphone.');
      return;
    }
    const wav = sliceAndEncodeWav(samples, sampleRateRef.current);
    const durationSec = samples.length / sampleRateRef.current;
    void postTurn(line, { audio: wav, durationSec, hold, ...(releaseSend ? { releaseSend: true } : {}) });
  };

  const handleVad = (e: VadEvent) => {
    const line = lineRef.current;
    if (!line || line.ended) return;
    if (e.type === 'utteranceStart') {
      line.flushTimer.cancel();
      if (line.sendWindow.pause()) line.sendHeld = true;
      const playing = ttsRef.current?.playing;
      if (playing && !bargeInRef.current) return;
      if (playing) {
        ttsRef.current?.stop();
        abortTurn(line);
      }
      setHearing(true);
      return;
    }
    if (e.type === 'resumed') {
      setHearing(true);
      return;
    }
    if (e.type === 'utteranceEnd') {
      if (!e.capped) setHearing(false);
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
    setHearing(false);
    const seg = endT == null ? null : endPtt(hold, endT);
    if (!seg) {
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
    if (ttsRef.current?.playing) {
      ttsRef.current.stop();
      abortTurn(line);
    }
    setHearing(true);
    setHolding(true);
  }, []);

  const pttUp = useCallback(() => {
    if (!pttHoldRef.current) return;
    finishPtt(lastAudioTRef.current);
  }, [finishPtt]);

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

  const start = useCallback(async () => {
    if (!supported) {
      setError('Voice call needs a microphone and AudioWorklet.');
      return;
    }
    if (startingRef.current) return;
    const conversationId = convRef.current;
    const decision = resolveStart({
      active: activeRef.current,
      callConversationId: lineRef.current?.conversationId ?? null,
      conversationId,
      confirm: () => window.confirm(
        'A voice call is already active in another conversation.\n\nEnd the previous call and start a new call here?',
      ),
    });
    if (decision === 'ignore') return;
    if (decision === 'replace') hangupRef.current();
    if (!conversationId) {
      setError('Open a conversation first.');
      return;
    }
    startingRef.current = true;
    setStarting(true);
    const startAc = new AbortController();
    startAbortRef.current = startAc;
    setError(null);
    ttsRef.current?.unlock();
    try {
      const settings = await api.getVoiceSettings();
      const call = settings.call ?? VOICE_CALL_DEFAULTS;
      settingsRef.current = call;
      bargeInRef.current = call.bargeIn;
      const mode: VoiceCallInputMode = call.inputMode === 'push' ? 'push' : 'auto';
      inputModeRef.current = mode;
      setInputModeState(mode);
      lastAudioTRef.current = null;
      pttHoldRef.current = null;
      setHolding(false);
      const onsetRatio = VOICE_CALL_ONSET_RATIO[call.sensitivity] ?? VOICE_CALL_ONSET_RATIO.medium;
      const vad = createVad({
        onsetRatio,
        silenceMs: call.silenceMs,
        minOnsetMs: 100,
        minVoicedMs: 400,
        preRollMs: 300,
        maxUtteranceSec: Math.min(60, call.maxUtteranceSec),
        playbackBoost: call.headphones ? 1.0 : 1.8,
        bargeInMinMs: 250,
      });
      vadRef.current = vad;

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: !call.headphones,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      streamRef.current = stream;
      const ctx = new AudioContext();
      ctxRef.current = ctx;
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
      };
      tts.onIdle = () => vad.setPlayback(false);
      tts.unlock();
      ttsRef.current = tts;

      const { callId } = await api.startVoiceCall(conversationId);
      if (startAc.signal.aborted) {
        void api.endVoiceCall(callId).catch(() => {});
        teardownMedia();
        ttsRef.current?.stop();
        ttsRef.current = null;
        return;
      }
      const line = createCallLine({ callId, conversationId, title: conversationId });
      const pending = lastPendingInteraction(eventsRef.current);
      line.spokenInteraction = pending && pending.type === 'interaction_request'
        ? (interactionRequestId(pending.payload) ?? null)
        : null;
      line.lastSpokenAt = Date.now();
      lineRef.current = line;
      setCallConversationId(conversationId);
      try {
        window.sessionStorage.setItem('tierwyn.voiceCall.active', JSON.stringify({ callId, conversationId }));
      } catch { /* ignore */ }
      activeRef.current = true;
      setActive(true);
      setMuted(false);
      mutedRef.current = false;
      setCaptions([]);
      void postTurn(line, { kind: 'hello' });
    } catch (err) {
      teardownMedia();
      ttsRef.current?.stop();
      ttsRef.current = null;
      if (!startAc.signal.aborted) {
        setError(err instanceof Error ? err.message : String(err));
      }
      setActive(false);
      activeRef.current = false;
    } finally {
      if (startAbortRef.current === startAc) startAbortRef.current = null;
      startingRef.current = false;
      setStarting(false);
    }
  }, [supported, teardownMedia]);

  const cancelPendingSend = useCallback(() => {
    const line = lineRef.current;
    if (line?.sendWindow.cancel()) setPendingSend(null);
  }, []);

  const onBtwUpdated = useCallback((frame: BtwUpdatedFrame) => {
    const line = lineRef.current;
    if (!line || line.ended || !activeRef.current) return;
    if (frame.conversationId !== line.conversationId) return;
    if (frame.status !== 'done' && frame.status !== 'error') return;
    if (!line.pendingBtw.has(frame.btwId)) return;
    line.pendingBtw.delete(frame.btwId);
    void postTurnRef.current(line, { kind: 'btw', btwId: frame.btwId });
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
    window.addEventListener('blur', pttUp);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', pttUp);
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
    if (e.type === 'message') {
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
    if (e.type === 'message' && (e.payload as { final?: boolean }).final !== false) {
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
      if (edge === 'end-after-gap') {
        // The transcript is still being refetched: let the server summarise, and
        // don't report the same turn again when its message lands on screen.
        line.lastSpokenMsgTs = Date.now();
      } else if (opts.conversationId === callConversationId) {
        const ts = latestFinalMsgTs(opts.events);
        if (ts !== null) line.lastSpokenMsgTs = ts;
        const direct = shortPlainProseFromEvents(opts.events);
        if (direct) {
          speak(line, direct);
          return;
        }
      }
      void postTurn(line, { kind: 'report' });
    } else if (opts.conversationId === callConversationId) {
      // Catch fast pure-prose replies where callRunning === true was never observed by React.
      const ts = latestFinalMsgTs(opts.events);
      if (ts !== null && line.lastSpokenMsgTs !== null && ts > line.lastSpokenMsgTs) {
        line.lastSpokenMsgTs = ts;
        const direct = shortPlainProseFromEvents(opts.events);
        if (direct) {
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
    let saved: { callId?: string; conversationId?: string } | null = null;
    try {
      const raw = window.sessionStorage.getItem('tierwyn.voiceCall.active');
      saved = raw ? (JSON.parse(raw) as { callId?: string; conversationId?: string }) : null;
    } catch { /* ignore */ }
    if (saved?.conversationId === opts.conversationId) {
      autoRejoinTriedRef.current = true;
      void start();
    }
  }, [opts.conversationId, active, starting, start]);

  // Keep the call alive when switching to another conversation; it stays bound
  // to the attached line and is still active when the operator switches back.
  // Do not sendBeacon(/end) on pagehide so a refresh doesn't kill the server-side
  // call; closed tabs are still reaped by the server idle timeout.
  useEffect(() => {
    return () => {
      if (activeRef.current) hangup();
    };
  }, [hangup]);

  return {
    supported,
    active,
    callConversationId,
    starting,
    chip,
    level,
    muted,
    captions,
    error,
    agentElapsedSec,
    start,
    hangup,
    toggleMute,
    pendingSend,
    cancelPendingSend,
    inputMode,
    holding,
    toggleInputMode,
    pttDown,
    pttUp,
    onBtwUpdated,
  };
}
