/**
 * Sentence TTS queue. Synthesises up to 2 ahead; plays sequentially on one
 * HTMLAudioElement (AEC-friendly) or speechSynthesis for provider 'browser'.
 */

import type { TtsProvider } from '@tierwyn/shared';

const SILENT_WAV =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=';

export interface TtsQueue {
  enqueue(text: string): void;
  stop(): void;
  unlock(): void;
  readonly playing: boolean;
  onIdle: (() => void) | null;
  onPlayingChange: ((playing: boolean) => void) | null;
}

export interface TtsQueueOpts {
  provider: TtsProvider;
  synthesize?: (text: string, signal: AbortSignal) => Promise<Blob | null>;
}

interface Job {
  text: string;
  blob: Blob | null;
  ready: boolean;
  browser: boolean;
  fetching: boolean;
}

export function createTtsQueue(opts: TtsQueueOpts): TtsQueue {
  const jobs: Job[] = [];
  const fetchAbort = new Set<AbortController>();
  let playing = false;
  let audio: HTMLAudioElement | null = null;
  let objectUrl: string | null = null;
  let utterance: SpeechSynthesisUtterance | null = null;
  let pumping = false;

  const queue: TtsQueue = {
    enqueue(text: string) {
      const t = text.trim();
      if (!t) return;
      jobs.push({
        text: t,
        blob: null,
        ready: opts.provider === 'browser',
        browser: opts.provider === 'browser',
        fetching: false,
      });
      void fillAhead();
      void pump();
    },
    stop() {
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
      setPlaying(false);
      queue.onIdle?.();
    },
    unlock() {
      if (typeof Audio === 'undefined') return;
      if (!audio) audio = new Audio(SILENT_WAV);
      void audio.play().then(() => {
        try { audio!.pause(); audio!.currentTime = 0; } catch { /* ignore */ }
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
    pumping = true;
    try {
      while (jobs.length > 0) {
        const job = jobs[0]!;
        if (!job.ready) {
          await fillAhead();
          if (!job.ready) break;
        }
        setPlaying(true);
        if (job.browser || !job.blob) await playBrowser(job.text);
        else await playBlob(job.blob);
        jobs.shift();
        void fillAhead();
      }
    } finally {
      pumping = false;
      if (jobs.length === 0) {
        setPlaying(false);
        queue.onIdle?.();
      } else if (jobs[0] && !jobs[0].ready) {
        // Waiting on synthesis; fillAhead will re-enter pump.
      }
    }
  }

  function playBrowser(text: string): Promise<void> {
    if (typeof speechSynthesis === 'undefined') return Promise.resolve();
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      utterance = u;
      u.onend = u.onerror = () => { if (utterance === u) utterance = null; resolve(); };
      speechSynthesis.speak(u);
    });
  }

  function playBlob(blob: Blob): Promise<void> {
    if (typeof Audio === 'undefined') return Promise.resolve();
    return new Promise((resolve) => {
      revoke();
      const url = URL.createObjectURL(blob);
      objectUrl = url;
      if (!audio) audio = new Audio();
      const el = audio;
      const done = () => {
        el.onended = null;
        el.onerror = null;
        resolve();
      };
      el.onended = done;
      el.onerror = done;
      el.src = url;
      void el.play().catch(done);
    });
  }

  return queue;
}
