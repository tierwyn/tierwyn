/**
 * Sentence TTS queue. Synthesises up to 2 ahead; plays sequentially on one
 * HTMLAudioElement (AEC-friendly) or speechSynthesis for provider 'browser'.
 */

import type { TtsProvider } from '@tierwyn/shared';
import { spokenFriendly } from '../speak.js';

const SILENT_WAV =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=';

export type SpeechOutcome = 'played' | 'cut' | 'unheard';

export interface TtsQueue {
  enqueue(text: string, o?: { lead?: Blob; onEnd?: (r: SpeechOutcome) => void }): void;
  stop(): void;
  unlock(): void;
  readonly playing: boolean;
  onIdle: (() => void) | null;
  onPlayingChange: ((playing: boolean) => void) | null;
}

export interface TtsQueueOpts {
  provider: TtsProvider;
  synthesize?: (text: string, signal: AbortSignal) => Promise<Blob | null>;
  /** Test seam: HTMLAudioElement constructor. Browser default is `Audio`. */
  AudioCtor?: { new (src?: string): HTMLAudioElement };
  /** Test seam: per-job synthesis watchdog. Default SYNTH_TIMEOUT_MS. */
  synthTimeoutMs?: number;
}

/** Kokoro holds a single engine lock per synthesis: a long text can occupy it
 *  for minutes and every queued request behind it just hangs. A stuck fetch
 *  must not head-of-line block the queue (long hangs can cause minutes of total
 *  silence, hellos included). Sentence-scale synthesis takes seconds — 20s is
 *  generous; on timeout the job falls back to browser speechSynthesis so the
 *  voice keeps flowing. */
export const SYNTH_TIMEOUT_MS = 20_000;

interface Job {
  text: string;
  blob: Blob | null;
  ready: boolean;
  browser: boolean;
  fetching: boolean;
  lead?: Blob;
  onEnd?: (r: SpeechOutcome) => void;
  started: boolean;
}

export function createTtsQueue(opts: TtsQueueOpts): TtsQueue {
  const Ctor = opts.AudioCtor ?? (typeof Audio !== 'undefined' ? Audio : undefined);
  const jobs: Job[] = [];
  const fetchAbort = new Set<AbortController>();
  let playing = false;
  let audio: HTMLAudioElement | null = null;
  let objectUrl: string | null = null;
  let utterance: SpeechSynthesisUtterance | null = null;
  let pumping = false;
  let gen = 0;
  let settlePlay: (() => void) | null = null;

  const queue: TtsQueue = {
    enqueue(text: string, o?: { lead?: Blob; onEnd?: (r: SpeechOutcome) => void }) {
      const t = spokenFriendly(text);
      if (!t) { o?.onEnd?.('played'); return; }
      jobs.push({
        text: t,
        blob: null,
        ready: opts.provider === 'browser',
        browser: opts.provider === 'browser',
        fetching: false,
        ...(o?.lead ? { lead: o.lead } : {}),
        ...(o?.onEnd ? { onEnd: o.onEnd } : {}),
        started: false,
      });
      void fillAhead();
      void pump();
    },
    stop() {
      const pending = jobs.slice();
      gen += 1;
      jobs.length = 0;
      for (const c of fetchAbort) c.abort();
      fetchAbort.clear();
      if (typeof speechSynthesis !== 'undefined') {
        try { speechSynthesis.cancel(); } catch { /* ignore */ }
      }
      utterance = null;
      if (audio) {
        try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
      }
      revoke();
      // load() with no src never fires ended/error — settle the in-flight playBlob
      // so pump() can exit and a later enqueue can start a new loop.
      settlePlay?.();
      settlePlay = null;
      pumping = false;
      setPlaying(false);
      queue.onIdle?.();
      for (let i = 0; i < pending.length; i++) {
        const job = pending[i]!;
        job.onEnd?.(job.started && i === 0 ? 'cut' : 'unheard');
      }
    },
    unlock() {
      if (!Ctor) return;
      if (playing) return;
      if (!audio) audio = new Ctor();
      const el = audio;
      // stop() strips src, and play() without one stays pending until the next
      // real clip starts, so the pause below would silence that clip. Always
      // unlock on the silent source, and only ever pause that source.
      el.src = SILENT_WAV;
      void el.play().then(() => {
        if (el.src !== SILENT_WAV) return;
        try { el.pause(); el.currentTime = 0; } catch { /* ignore */ }
      }).catch(() => { /* autoplay blocked until a later gesture */ });
    },
    get playing() { return playing; },
    onIdle: null,
    onPlayingChange: null,
  };

  function revoke(): void {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  }

  function setPlaying(on: boolean): void {
    if (playing === on) return;
    playing = on;
    queue.onPlayingChange?.(on);
  }

  async function fillAhead(): Promise<void> {
    if (opts.provider === 'browser') return;
    let ahead = 0;
    for (const job of jobs) {
      if (ahead >= 2) break;
      if (job.ready || job.fetching) {
        ahead++;
        continue;
      }
      job.fetching = true;
      ahead++;
      const ac = new AbortController();
      fetchAbort.add(ac);
      const timer = setTimeout(() => ac.abort(), opts.synthTimeoutMs ?? SYNTH_TIMEOUT_MS);
      void (async () => {
        try {
          const blob = await synthesize(job.text, ac.signal);
          job.blob = blob;
          job.browser = !blob;
          job.ready = true;
        } catch {
          job.browser = true;
          job.ready = true;
        } finally {
          clearTimeout(timer);
          job.fetching = false;
          fetchAbort.delete(ac);
          void pump();
        }
      })();
    }
  }

  async function synthesize(text: string, signal: AbortSignal): Promise<Blob | null> {
    if (opts.synthesize) return opts.synthesize(text, signal);
    const res = await fetch('/tts/synthesize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      signal,
      body: JSON.stringify({ text, provider: opts.provider }),
    });
    if (!res.ok) return null;
    return res.blob();
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    const myGen = gen;
    pumping = true;
    try {
      while (jobs.length > 0) {
        if (myGen !== gen) return;
        const job = jobs[0]!;
        if (!job.ready) {
          await fillAhead();
          if (myGen !== gen) return;
          if (!job.ready) break;
        }
        setPlaying(true);
        job.started = true;
        if (job.lead) {
          await playBlob(job.lead);
          if (myGen !== gen) return;
        }
        if (job.browser || !job.blob) await playBrowser(job.text);
        else await playBlob(job.blob);
        if (myGen !== gen) return;
        jobs.shift();
        job.onEnd?.('played');
        void fillAhead();
      }
    } finally {
      if (myGen === gen) {
        pumping = false;
        if (jobs.length === 0) {
          setPlaying(false);
          queue.onIdle?.();
        } else if (jobs[0] && !jobs[0].ready) {
          // Waiting on synthesis; fillAhead will re-enter pump.
        }
      }
    }
  }

  function playBrowser(text: string): Promise<void> {
    if (typeof speechSynthesis === 'undefined') return Promise.resolve();
    return new Promise((resolve) => {
      const myGen = gen;
      const u = new SpeechSynthesisUtterance(text);
      utterance = u;
      const done = () => {
        if (utterance === u) utterance = null;
        if (settlePlay === done) settlePlay = null;
        resolve();
      };
      settlePlay = done;
      u.onend = u.onerror = done;
      speechSynthesis.speak(u);
      if (myGen !== gen) done();
    });
  }

  function playBlob(blob: Blob): Promise<void> {
    if (!Ctor) return Promise.resolve();
    return new Promise((resolve) => {
      revoke();
      const url = URL.createObjectURL(blob);
      objectUrl = url;
      if (!audio) audio = new Ctor();
      const el = audio;
      const done = () => {
        el.onended = null;
        el.onerror = null;
        if (settlePlay === done) settlePlay = null;
        resolve();
      };
      settlePlay = done;
      el.onended = done;
      el.onerror = done;
      el.src = url;
      void el.play().catch(done);
    });
  }

  return queue;
}
