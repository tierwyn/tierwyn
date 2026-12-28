/** Inline AudioWorklet processor source. Posts 20 ms Float32 frames + RMS. */
export const VOICE_CALL_WORKLET_NAME = 'voice-call-capture';

export const VOICE_CALL_WORKLET_SOURCE = `
class VoiceCallCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this._acc = new Float32Array(0);
    this._frame = Math.max(1, Math.round(sampleRate * 0.02));
  }
  process(inputs) {
    // No input while the mic is being switched. Post silence: the sample ring is contiguous,
    // so a skipped stretch would shift every later slice.
    const input = inputs[0] && inputs[0][0];
    const ch = input && input.length ? input : new Float32Array(128);
    const merged = new Float32Array(this._acc.length + ch.length);
    merged.set(this._acc, 0);
    merged.set(ch, this._acc.length);
    let offset = 0;
    while (merged.length - offset >= this._frame) {
      const frame = merged.subarray(offset, offset + this._frame);
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      const copy = new Float32Array(frame);
      this.port.postMessage({ t: currentTime * 1000, samples: copy, rms: Math.sqrt(sum / frame.length) });
      offset += this._frame;
    }
    this._acc = merged.subarray(offset);
    return true;
  }
}
registerProcessor('${VOICE_CALL_WORKLET_NAME}', VoiceCallCapture);
`;

export function voiceCallSupported(): boolean {
  return typeof navigator !== 'undefined'
    && !!navigator.mediaDevices
    && typeof navigator.mediaDevices.getUserMedia === 'function'
    && typeof AudioWorkletNode !== 'undefined'
    && typeof AudioContext !== 'undefined';
}
