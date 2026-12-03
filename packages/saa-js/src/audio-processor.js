/**
 * AudioWorklet processor that captures PCM audio and sends it to the main thread.
 *
 * Resamples the context's rate to 16 kHz: a low-pass filter when downsampling,
 * then linear interpolation. The filter history and the read position carry
 * over from one render quantum to the next, so the output is exactly 16,000
 * samples a second with no gaps at block boundaries. If the context already
 * runs at 16 kHz, samples pass through. Same algorithm as StreamResampler in
 * capture.ts (used by feedAudio); keep the two in step.
 *
 * Output: Int16 PCM ArrayBuffer of 1600 samples (100 ms) via port.postMessage (transferable).
 */

const TARGET_RATE = 16000;
const SEND_INTERVAL_SAMPLES = 1600; // 100ms at 16kHz

// Blackman-windowed sinc: -6 dB at 0.45 × toRate, stopband from toRate / 2.
function lowPassTaps(fromRate, toRate) {
  const cutoff = 0.45 * toRate;
  const transition = 0.1 * toRate; // Blackman: transition ≈ 5.5 × fromRate / taps
  let n = Math.ceil((5.5 * fromRate) / transition);
  if (n % 2 === 0) n += 1;
  const taps = new Float32Array(n);
  const fc = cutoff / fromRate;
  const mid = (n - 1) / 2;
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const x = k - mid;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const window =
      0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (n - 1));
    taps[k] = sinc * window;
    sum += taps[k];
  }
  for (let k = 0; k < n; k++) taps[k] /= sum;
  return taps;
}

class StreamResampler {
  constructor(fromRate, toRate) {
    this.step = fromRate / toRate;
    this.taps = fromRate > toRate ? lowPassTaps(fromRate, toRate) : null;
    this.history = new Float32Array(this.taps ? this.taps.length - 1 : 0);
    this.carry = new Float32Array(0);
    this.pos = 0;
  }

  process(input) {
    if (this.step === 1 || input.length === 0) return input;
    const x = this.taps ? this._filter(input) : input;

    const buf = new Float32Array(this.carry.length + x.length);
    buf.set(this.carry);
    buf.set(x, this.carry.length);

    const out = new Float32Array(Math.ceil(buf.length / this.step) + 1);
    let n = 0;
    let pos = this.pos;
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos);
      out[n++] = buf[i] + (buf[i + 1] - buf[i]) * (pos - i);
      pos += this.step;
    }
    const keepFrom = Math.min(Math.floor(pos), buf.length);
    this.carry = buf.slice(keepFrom);
    this.pos = pos - keepFrom;
    return out.subarray(0, n);
  }

  _filter(x) {
    const h = this.taps;
    const m = h.length - 1;
    const ext = new Float32Array(m + x.length);
    ext.set(this.history);
    ext.set(x, m);
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      let acc = 0;
      const base = i + m;
      for (let k = 0; k <= m; k++) acc += h[k] * ext[base - k];
      y[i] = acc;
    }
    this.history = ext.slice(x.length);
    return y;
  }
}

class PCMCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._resampler = new StreamResampler(sampleRate, TARGET_RATE);
    this._buffer = new Float32Array(SEND_INTERVAL_SAMPLES);
    this._filled = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    this._accumulate(this._resampler.process(input[0]));
    return true;
  }

  _accumulate(samples) {
    let offset = 0;
    while (offset < samples.length) {
      const n = Math.min(SEND_INTERVAL_SAMPLES - this._filled, samples.length - offset);
      this._buffer.set(samples.subarray(offset, offset + n), this._filled);
      this._filled += n;
      offset += n;
      if (this._filled === SEND_INTERVAL_SAMPLES) {
        const pcm16 = new Int16Array(SEND_INTERVAL_SAMPLES);
        for (let i = 0; i < SEND_INTERVAL_SAMPLES; i++) {
          const s = Math.max(-1, Math.min(1, this._buffer[i]));
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
        this._filled = 0;
      }
    }
  }
}

registerProcessor("pcm-capture", PCMCaptureProcessor);
