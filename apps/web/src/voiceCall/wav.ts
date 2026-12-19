/**
 * 16-bit PCM WAV helpers. Downsample to 16 kHz mono for whisper.
 */

export const WAV_SAMPLE_RATE = 16_000;

export function downsampleTo16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === WAV_SAMPLE_RATE) return samples.slice();
  if (sourceRate <= 0 || samples.length === 0) return new Float32Array(0);
  const outLen = Math.floor(samples.length * WAV_SAMPLE_RATE / sourceRate);
  const out = new Float32Array(outLen);
  const ratio = sourceRate / WAV_SAMPLE_RATE;
  const last = samples.length - 1;
  for (let i = 0; i < outLen; i++) {
    const src = i * ratio;
    const i0 = Math.min(last, Math.floor(src));
    const i1 = Math.min(last, i0 + 1);
    const frac = src - i0;
    out[i] = samples[i0]! * (1 - frac) + samples[i1]! * frac;
  }
  return out;
}

function toInt16(sample: number): number {
  const s = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
}

export function encodeWavPcm16(samples: Float32Array, sampleRate = WAV_SAMPLE_RATE): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(o, toInt16(samples[i]!), true);
    o += 2;
  }
  return buffer;
}

export function sliceAndEncodeWav(
  samples: Float32Array,
  sourceRate: number,
): Blob {
  const pcm = downsampleTo16k(samples, sourceRate);
  return new Blob([encodeWavPcm16(pcm)], { type: 'audio/wav' });
}
