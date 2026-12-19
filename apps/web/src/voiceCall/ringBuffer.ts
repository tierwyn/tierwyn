/**
 * ~35 s of mono Float32 audio, sliced by the same millisecond clock the VAD uses.
 */

export class SampleRing {
  private readonly buf: Float32Array;
  private readonly sampleRate: number;
  private write = 0;
  private filled = 0;
  private t0 = 0;
  private hasT0 = false;

  constructor(maxSeconds: number, sampleRate: number) {
    this.sampleRate = sampleRate;
    this.buf = new Float32Array(Math.max(1, Math.ceil(maxSeconds * sampleRate)));
  }

  push(t: number, samples: Float32Array): void {
    if (samples.length === 0) return;
    if (!this.hasT0) {
      this.t0 = t;
      this.hasT0 = true;
    }
    for (let i = 0; i < samples.length; i++) {
      this.buf[this.write] = samples[i]!;
      this.write = (this.write + 1) % this.buf.length;
      if (this.filled < this.buf.length) {
        this.filled++;
      } else {
        this.t0 += 1000 / this.sampleRate;
      }
    }
  }

  slice(startT: number, endT: number): Float32Array {
    if (!this.hasT0 || this.filled === 0 || endT <= startT) return new Float32Array(0);
    const sr = this.sampleRate;
    const startOffset = Math.max(0, Math.floor((startT - this.t0) * sr / 1000));
    const endOffset = Math.min(this.filled, Math.ceil((endT - this.t0) * sr / 1000));
    const n = Math.max(0, endOffset - startOffset);
    const out = new Float32Array(n);
    const oldest = this.filled < this.buf.length ? 0 : this.write;
    for (let i = 0; i < n; i++) {
      out[i] = this.buf[(oldest + startOffset + i) % this.buf.length]!;
    }
    return out;
  }

  reset(): void {
    this.write = 0;
    this.filled = 0;
    this.hasT0 = false;
  }
}
