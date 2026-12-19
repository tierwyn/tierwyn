import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentStatus, NormalisedEvent, TtsProvider, VoiceCallSettings } from '@tierwyn/shared';
import { VOICE_CALL_DEFAULTS, VOICE_CALL_ONSET_RATIO } from '@tierwyn/shared';
import { api } from './api.js';
import { createVad, type Vad } from './voiceCall/vad.js';
import { SampleRing } from './voiceCall/ringBuffer.js';
import { sliceAndEncodeWav } from './voiceCall/wav.js';
import { createTtsQueue, type TtsQueue } from './voiceCall/ttsQueue.js';
import { readNdjson, type VoiceCallNdjson } from './voiceCall/ndjson.js';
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
  events: NormalisedEvent[];
  sendFromCall: (text: string) => SendFromCallResult;
  ttsProvider: TtsProvider;
}

export interface UseVoiceCallResult {
  supported: boolean;
  active: boolean;
  chip: VoiceCallChip;
  level: number;
  muted: boolean;
  captions: VoiceCallCaption[];
  error: string | null;
  agentElapsedSec: number;
  start: () => Promise<void>;
  hangup: () => void;
  toggleMute: () => void;
}

const RING_SECONDS = 35;
const MAX_CAPTIONS = 6;

export function useVoiceCall(opts: UseVoiceCallOpts): UseVoiceCallResult {
  const supported = voiceCallSupported();
  const [active, setActive] = useState(false);
  const [chip, setChip] = useState<VoiceCallChip>('listening');
  const [level, setLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [captions, setCaptions] = useState<VoiceCallCaption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [agentElapsedSec, setAgentElapsedSec] = useState(0);
  const [ttsPlaying, setTtsPlaying] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [hearing, setHearing] = useState(false);

  const callIdRef = useRef<string | null>(null);
  const convRef = useRef<string | undefined>(opts.conversationId);
  convRef.current = opts.conversationId;
  const callConvRef = useRef<string | null>(null);
  const vadRef = useRef<Vad | null>(null);
  const ringRef = useRef<SampleRing | null>(null);
  const ttsRef = useRef<TtsQueue | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const turnAbortRef = useRef<AbortController | null>(null);
  const pendingPrefixRef = useRef('');
  const settingsRef = useRef<VoiceCallSettings>(VOICE_CALL_DEFAULTS);
  const bargeInRef = useRef(true);
  const sendRef = useRef(opts.sendFromCall);
  sendRef.current = opts.sendFromCall;
  const captionSeq = useRef(0);
  const sawRunningRef = useRef(false);
  const runningSinceRef = useRef<number | null>(null);
  const spokenInteractionRef = useRef<string | null>(null);
  const sampleRateRef = useRef(48000);
  const activeRef = useRef(false);
  const mutedRef = useRef(false);
  const thinkingRef = useRef(false);
  const handleVadRef = useRef<(type: string, startT: number, endT?: number) => void>(() => {});

  const addCaption = useCallback((kind: VoiceCallCaptionKind, text: string) => {
    const id = ++captionSeq.current;
    setCaptions((prev) => [...prev, { id, kind, text }].slice(-MAX_CAPTIONS));
  }, []);

  const speak = useCallback((text: string) => {
    const t = text.trim();
    if (!t) return;
    ttsRef.current?.enqueue(t);
    addCaption('voice', t);
  }, [addCaption]);

  const abortTurn = useCallback(() => {
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    thinkingRef.current = false;
    setThinking(false);
  }, []);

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
    const id = callIdRef.current;
    callIdRef.current = null;
    activeRef.current = false;
    abortTurn();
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
    sawRunningRef.current = false;
    runningSinceRef.current = null;
    pendingPrefixRef.current = '';
    spokenInteractionRef.current = null;
    callConvRef.current = null;
    if (id) {
      void api.endVoiceCall(id).catch(() => {});
    }
  }, [abortTurn, teardownMedia]);

  const postTurn = useCallback(async (init: RequestInit & { kind?: 'hello' | 'report' } | { audio: Blob; prefix?: string }) => {
    const callId = callIdRef.current;
    if (!callId) return;
    abortTurn();
    const ac = new AbortController();
    turnAbortRef.current = ac;
    thinkingRef.current = true;
    setThinking(true);
    try {
      let res: Response;
      if ('audio' in init) {
        const fd = new FormData();
        fd.append('audio', init.audio, 'utterance.wav');
        if (init.prefix) fd.append('prefix', init.prefix);
        res = await api.voiceCallTurn(callId, fd, ac.signal);
      } else {
        res = await api.voiceCallTurn(callId, { kind: init.kind }, ac.signal);
      }
      if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        setError(msg.slice(0, 200) || `turn ${res.status}`);
        return;
      }
      let heard = '';
      let forwarded = false;
      let waited = false;
      let said: string[] = [];
      for await (const line of readNdjson<VoiceCallNdjson>(res)) {
        if (ac.signal.aborted) break;
        if (line.t === 'dropped') return;
        if (line.t === 'error') {
          setError(line.message);
          return;
        }
        if (line.t === 'heard') {
          heard = line.text;
          addCaption('you', line.text);
        }
        if (line.t === 'decision') {
          waited = !!line.wait;
          if (line.wait) {
            pendingPrefixRef.current = [pendingPrefixRef.current, heard].filter(Boolean).join(' ');
            return;
          }
          pendingPrefixRef.current = '';
          if (line.forward && line.text.trim()) {
            forwarded = true;
            const result = sendRef.current(line.text);
            if (result.note) speak(result.note);
            if (result.forwarded) addCaption(result.queued ? 'queued' : 'sent', line.text);
            else if (result.note) { /* blocked note already spoken */ }
          }
        }
        if (line.t === 'say' && line.text.trim()) {
          said.push(line.text);
          speak(line.text);
        }
        if (line.t === 'done') break;
      }
      void heard;
      void forwarded;
      void waited;
      void said;
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (turnAbortRef.current === ac) {
        turnAbortRef.current = null;
        thinkingRef.current = false;
        setThinking(false);
      }
    }
  }, [abortTurn, addCaption, speak]);

  const handleVad = useCallback((type: string, startT: number, endT?: number) => {
    if (type === 'utteranceStart') {
      const playing = ttsRef.current?.playing;
      if (playing && !bargeInRef.current) return;
      if (playing) {
        ttsRef.current?.stop();
        abortTurn();
      } else if (thinkingRef.current) {
        abortTurn();
      }
      setHearing(true);
      return;
    }
    if (type === 'resumed') {
      abortTurn();
      setHearing(true);
      return;
    }
    if (type === 'utteranceEnd' && endT !== undefined) {
      setHearing(false);
      const ring = ringRef.current;
      if (!ring) return;
      const samples = ring.slice(startT, endT);
      if (samples.length < 1600) return; // < ~100 ms at 16 kHz after downsample; VAD already gated
      const wav = sliceAndEncodeWav(samples, sampleRateRef.current);
      const prefix = pendingPrefixRef.current || undefined;
      void postTurn({ audio: wav, prefix });
    }
  }, [abortTurn, postTurn]);

  handleVadRef.current = handleVad;

  const start = useCallback(async () => {
    if (!supported) {
      setError('Voice call needs a microphone and AudioWorklet.');
      return;
    }
    const conversationId = convRef.current;
    if (!conversationId) {
      setError('Open a conversation first.');
      return;
    }
    setError(null);
    ttsRef.current?.unlock();
    try {
      const settings = await api.getVoiceSettings();
      const call = settings.call ?? VOICE_CALL_DEFAULTS;
      settingsRef.current = call;
      bargeInRef.current = call.bargeIn;
      const onsetRatio = VOICE_CALL_ONSET_RATIO[call.sensitivity] ?? VOICE_CALL_ONSET_RATIO.medium;
      const vad = createVad({
        onsetRatio,
        silenceMs: call.silenceMs,
        minOnsetMs: 100,
        minVoicedMs: 400,
        preRollMs: 300,
        maxUtteranceSec: call.maxUtteranceSec,
        playbackBoost: 1.8,
        bargeInMinMs: 250,
      });
      vadRef.current = vad;

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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
        ringRef.current?.push(t, samples);
        setLevel(Math.min(1, rms / 0.08));
        if (!activeRef.current || mutedRef.current) return;
        for (const e of vad.push({ t, rms })) {
          handleVadRef.current(e.type, e.startT, 'endT' in e ? e.endT : undefined);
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
      callIdRef.current = callId;
      callConvRef.current = conversationId;
      activeRef.current = true;
      setActive(true);
      setMuted(false);
      mutedRef.current = false;
      setCaptions([]);
      void postTurn({ kind: 'hello' });
    } catch (err) {
      teardownMedia();
      setError(err instanceof Error ? err.message : String(err));
      setActive(false);
      activeRef.current = false;
    }
  }, [supported, postTurn, teardownMedia]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      const next = !m;
      mutedRef.current = next;
      vadRef.current?.setMuted(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (muted) setChip('muted');
    else if (ttsPlaying) setChip('speaking');
    else if (thinking) setChip('thinking');
    else if (hearing) setChip('hearing');
    else if (opts.agentStatus === 'running') setChip('agent');
    else setChip('listening');
  }, [muted, ttsPlaying, thinking, hearing, opts.agentStatus]);

  useEffect(() => {
    if (!active) {
      sawRunningRef.current = false;
      runningSinceRef.current = null;
      setAgentElapsedSec(0);
      return;
    }
    if (opts.agentStatus === 'running') {
      if (!sawRunningRef.current) runningSinceRef.current = Date.now();
      sawRunningRef.current = true;
    } else if (sawRunningRef.current && (opts.agentStatus === 'done' || opts.agentStatus === 'idle' || opts.agentStatus === 'error')) {
      sawRunningRef.current = false;
      runningSinceRef.current = null;
      void postTurn({ kind: 'report' });
    }
  }, [opts.agentStatus, active, postTurn]);

  useEffect(() => {
    if (!active || opts.agentStatus !== 'running' || !runningSinceRef.current) return;
    const tick = () => setAgentElapsedSec(Math.max(0, Math.round((Date.now() - (runningSinceRef.current ?? Date.now())) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [active, opts.agentStatus]);

  useEffect(() => {
    if (!active) return;
    let pending: NormalisedEvent | undefined;
    const open = new Map<string, NormalisedEvent>();
    for (const e of opts.events) {
      if (e.type === 'interaction_request') {
        const id = e.payload.requestId;
        open.set(id, e);
        pending = e;
      } else if (e.type === 'interaction_resolved') {
        open.delete(e.payload.requestId);
        pending = undefined;
      }
    }
    const last = [...open.values()].at(-1) ?? pending;
    if (!last || last.type !== 'interaction_request') return;
    const id = last.payload.requestId;
    if (spokenInteractionRef.current === id) return;
    spokenInteractionRef.current = id;
    const tool = last.payload.toolName?.trim() || 'a tool';
    speak(`It needs your approval for ${tool}.`);
  }, [opts.events, active, speak]);

  useEffect(() => {
    if (active && callConvRef.current && opts.conversationId !== callConvRef.current) {
      hangup();
    }
  }, [opts.conversationId, active, hangup]);

  useEffect(() => {
    const onPageHide = () => {
      const id = callIdRef.current;
      if (!id) return;
      try {
        navigator.sendBeacon(`/voice-call/${encodeURIComponent(id)}/end`);
      } catch { /* ignore */ }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      if (activeRef.current) hangup();
    };
  }, [hangup]);

  return {
    supported,
    active,
    chip,
    level,
    muted,
    captions,
    error,
    agentElapsedSec,
    start,
    hangup,
    toggleMute,
  };
}
