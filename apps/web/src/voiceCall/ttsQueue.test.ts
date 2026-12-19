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
});
