import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTtsQueue } from './ttsQueue.js';

const origCreate = URL.createObjectURL;
const origRevoke = URL.revokeObjectURL;

class FakeAudio {
  src = '';
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause(): void { /* no events */ }
  load(): void { /* HTML: load() with no src fires emptied/abort, not ended/error */ }
  play(): Promise<void> { return Promise.resolve(); }
  removeAttribute(name: string): void {
    if (name === 'src') this.src = '';
  }
}

function blobOf(n: number): Blob {
  return new Blob([new Uint8Array(n)], { type: 'audio/wav' });
}

describe('createTtsQueue', () => {
  beforeAll(() => {
    URL.createObjectURL = () => 'blob:fake-tts';
    URL.revokeObjectURL = () => {};
  });
  afterAll(() => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('plays a later enqueue after stop() during playback (barge-in)', async () => {
    const played: string[] = [];
    const audio = new FakeAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    const q = createTtsQueue({
      provider: 'piper',
      synthesize: async (text) => {
        played.push(`syn:${text}`);
        return blobOf(8);
      },
      AudioCtor,
    });

    q.enqueue('first sentence here.');
    await new Promise((r) => setTimeout(r, 20));
    expect(audio.src).toBeTruthy();
    expect(audio.onended).toBeTypeOf('function');

    q.stop();
    expect(audio.src).toBe('');

    q.enqueue('second sentence after barge-in.');
    await new Promise((r) => setTimeout(r, 20));
    expect(played).toContain('syn:second sentence after barge-in.');
    expect(audio.src).toBeTruthy();
    expect(audio.onended).toBeTypeOf('function');
    audio.onended?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(q.playing).toBe(false);
  });

  it('falls back to browser TTS when synthesis hangs past the watchdog', async () => {
    let aborted = false;
    const audio = new FakeAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    const idle: boolean[] = [];
    const q = createTtsQueue({
      provider: 'kokoro',
      synthTimeoutMs: 15,
      synthesize: (_text, signal) => new Promise<Blob | null>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = signal.aborted;
          reject(new Error('aborted'));
        }, { once: true });
      }),
      AudioCtor,
    });
    q.onIdle = () => idle.push(true);

    q.enqueue('slow sentence that must not block the queue.');
    await new Promise((r) => setTimeout(r, 80));

    // Watchdog aborted the hung fetch; job fell back to browser speechSynthesis
    // (absent in tests → plays as an instant no-op) and the queue drained.
    expect(aborted).toBe(true);
    expect(audio.src).toBe('');
    expect(idle.length).toBeGreaterThan(0);
    expect(q.playing).toBe(false);

    // The queue still accepts and synthesises new jobs afterwards.
    const played: string[] = [];
    const q2 = createTtsQueue({
      provider: 'kokoro',
      synthTimeoutMs: 15,
      synthesize: async (text) => {
        played.push(text);
        return blobOf(8);
      },
      AudioCtor,
    });
    q2.enqueue('next call works fine.');
    await new Promise((r) => setTimeout(r, 20));
    audio.onended?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(played).toContain('next call works fine.');
    expect(audio.src).toBe('blob:fake-tts');
  });

  it('does not spuriously abort synthesis that finishes within the watchdog', async () => {
    const audio = new FakeAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    let sawAbort = false;
    const q = createTtsQueue({
      provider: 'kokoro',
      synthTimeoutMs: 60,
      synthesize: (_text, signal) => new Promise<Blob | null>((resolve) => {
        signal.addEventListener('abort', () => { sawAbort = true; }, { once: true });
        setTimeout(() => resolve(blobOf(8)), 15);
      }),
      AudioCtor,
    });

    q.enqueue('slow but under the limit.');
    await new Promise((r) => setTimeout(r, 90));

    expect(sawAbort).toBe(false);
    expect(audio.src).toBe('blob:fake-tts');
    audio.onended?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(q.playing).toBe(false);
  });

  it('plays the lead first and reports each outcome once', async () => {
    const audio = new FakeAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    const q = createTtsQueue({ provider: 'kokoro', synthesize: async () => blobOf(8), AudioCtor });
    const log: string[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 10));
    q.enqueue('Billing refactor finished.', { lead: blobOf(4), onEnd: (r) => log.push(`a:${r}`) });
    await tick();
    audio.onended?.();               // lead done
    await tick();
    expect(log).toEqual([]);         // text still playing
    audio.onended?.();
    await tick();
    expect(log).toEqual(['a:played']);
    q.enqueue('one', { onEnd: (r) => log.push(`b:${r}`) });
    q.enqueue('two', { onEnd: (r) => log.push(`c:${r}`) });
    await tick();
    q.stop();
    await tick();
    expect(log).toEqual(['a:played', 'b:cut', 'c:unheard']);
  });

  it('sanitises UUIDs, hashes, and drops empty-after-sanitise sentences before synthesis', async () => {
    const synthTexts: string[] = [];
    const audio = new FakeAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    const q = createTtsQueue({
      provider: 'piper',
      synthesize: async (text) => {
        synthTexts.push(text);
        return blobOf(8);
      },
      AudioCtor,
    });

    q.enqueue('1e03ee1d-d6a2-4a47-8b2a-1234567890ab');
    q.enqueue('task 1e03ee1d-d6a2-4a47-8b2a-1234567890ab done in abc1234');
    await new Promise((r) => setTimeout(r, 20));
    expect(synthTexts).toEqual(['task done in']);
    audio.onended?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(q.playing).toBe(false);
  });

  // Per the HTML spec, play() on an element without a src stays pending and
  // resolves when the NEXT source starts, so its handler can hit a real clip.
  class SpecAudio extends FakeAudio {
    paused = true;
    private waiting: Array<() => void> = [];
    pause(): void { this.paused = true; }
    play(): Promise<void> {
      this.paused = false;
      return new Promise((resolve) => {
        this.waiting.push(resolve);
        if (this.src) for (const r of this.waiting.splice(0)) r();
      });
    }
  }

  it('speaks the first line after a hold/switch (stop, then unlock)', async () => {
    const audio = new SpecAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    const q = createTtsQueue({ provider: 'kokoro', synthesize: async () => blobOf(8), AudioCtor });
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const log: string[] = [];
    q.unlock();
    await tick();
    expect(audio.paused).toBe(true);

    q.stop();   // holdCurrent
    q.unlock(); // startCall
    q.enqueue('Billing refactor. The tests passed.', { onEnd: (r) => log.push(r) });
    await tick();
    expect(audio.src).toBe('blob:fake-tts');
    expect(audio.paused).toBe(false);
    audio.onended?.();
    await tick();
    expect(log).toEqual(['played']);
    expect(q.playing).toBe(false);
  });

  it('unlock never interrupts a clip that is playing', async () => {
    const audio = new SpecAudio();
    const AudioCtor = function AudioCtor() { return audio; } as unknown as { new (src?: string): HTMLAudioElement };
    const q = createTtsQueue({ provider: 'kokoro', synthesize: async () => blobOf(8), AudioCtor });
    q.enqueue('Still talking.');
    await new Promise((r) => setTimeout(r, 10));
    q.unlock();
    await new Promise((r) => setTimeout(r, 10));
    expect(audio.src).toBe('blob:fake-tts');
    expect(audio.paused).toBe(false);
  });

  it('settles a line that sanitises to nothing, so callers do not wait on it', () => {
    const q = createTtsQueue({ provider: 'kokoro', synthesize: async () => blobOf(8) });
    const log: string[] = [];
    q.enqueue('1e03ee1d-d6a2-4a47-8b2a-1234567890ab', { onEnd: (r) => log.push(r) });
    expect(log).toEqual(['played']);
  });
});
