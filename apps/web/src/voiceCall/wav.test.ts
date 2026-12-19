import { describe, expect, it } from 'vitest';
import { downsampleTo16k, encodeWavPcm16, WAV_SAMPLE_RATE } from './wav.js';

function ascii(buf: ArrayBuffer, offset: number, n: number): string {
  return String.fromCharCode(...new Uint8Array(buf, offset, n));
}

describe('encodeWavPcm16', () => {
  it('writes a PCM WAV header and matching data length', () => {
    const samples = new Float32Array(1600);
    const buf = encodeWavPcm16(samples, WAV_SAMPLE_RATE);
    expect(ascii(buf, 0, 4)).toBe('RIFF');
    expect(ascii(buf, 8, 4)).toBe('WAVE');
    expect(ascii(buf, 12, 4)).toBe('fmt ');
    expect(ascii(buf, 36, 4)).toBe('data');
    const view = new DataView(buf);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(WAV_SAMPLE_RATE);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(buf.byteLength).toBe(44 + samples.length * 2);
  });

  it('clips samples outside [-1, 1]', () => {
    const samples = new Float32Array([2, -2, 0]);
    const buf = encodeWavPcm16(samples, WAV_SAMPLE_RATE);
    const view = new DataView(buf);
    expect(view.getInt16(44, true)).toBe(32767);
    expect(view.getInt16(46, true)).toBe(-32768);
    expect(view.getInt16(48, true)).toBe(0);
  });
});

describe('downsampleTo16k', () => {
  it('counts 48 kHz → 16 kHz samples as floor(n * 16000 / 48000)', () => {
    const n = 48000;
    const src = new Float32Array(n);
    for (let i = 0; i < n; i++) src[i] = i / n;
    const out = downsampleTo16k(src, 48000);
    expect(out.length).toBe(Math.floor(n * 16000 / 48000));
  });

  it('copies when already 16 kHz', () => {
    const src = new Float32Array([0.1, 0.2, 0.3]);
    const out = downsampleTo16k(src, 16000);
    expect(out[0]).toBeCloseTo(0.1, 5);
    expect(out[1]).toBeCloseTo(0.2, 5);
    expect(out[2]).toBeCloseTo(0.3, 5);
    expect(out).not.toBe(src);
  });
});
