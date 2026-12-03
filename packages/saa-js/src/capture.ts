import type { AudioCaptureOptions, VideoCaptureOptions } from "./types.js";
import { WORKLET_SOURCE } from "./worklet-source.js";

export const VIDEO_SEND_INTERVAL_MS = 250;
const VIDEO_BACKPRESSURE_BYTES = 1_000_000;
// Cap concurrent canvas.toBlob encodes. setInterval keeps firing even when a
// previous encode hasn't finished — on slow Windows machines a 1080p JPEG
// can take 200-400ms and the queue grows unboundedly, locking the main
// thread and starving the WS heartbeat. Drop frames instead.
const MAX_INFLIGHT_ENCODES = 2;

// wire audio format — keep in lock-step with the worklet (audio-processor.js)
export const TARGET_SAMPLE_RATE = 16000;
export const SEND_INTERVAL_SAMPLES = 1600; // 100 ms at 16 kHz

/** Normalize fed audio (Float32 / Int16 / raw int16 buffer) to float32 mono [-1, 1]. */
export function toFloat32Mono(
  audio: Int16Array | Float32Array | ArrayBuffer | ArrayBufferView,
): Float32Array {
  if (audio instanceof Float32Array) return audio;
  if (audio instanceof Int16Array) {
    const out = new Float32Array(audio.length);
    for (let i = 0; i < audio.length; i++) out[i] = audio[i]! / 32768;
    return out;
  }
  // raw buffer/view → little-endian int16 PCM
  const i16 =
    audio instanceof ArrayBuffer
      ? new Int16Array(audio)
      : new Int16Array(audio.buffer, audio.byteOffset, Math.floor(audio.byteLength / 2));
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) out[i] = i16[i]! / 32768;
  return out;
}

/**
 * Low-pass taps for downsampling `fromRate` to `toRate`: a Blackman-windowed
 * sinc with its -6 dB point at 0.45 × toRate and its stopband starting at the
 * output Nyquist (toRate / 2), so nothing above it folds back into the band.
 */
export function lowPassTaps(fromRate: number, toRate: number): Float32Array {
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
    sum += taps[k]!;
  }
  for (let k = 0; k < n; k++) taps[k] = taps[k]! / sum;
  return taps;
}

/**
 * Resamples audio that arrives in chunks of any size: a low-pass filter when
 * downsampling, then linear interpolation. The filter history and the read
 * position carry over from one chunk to the next, so the output rate is exact
 * and chunk boundaries leave no gaps. The capture worklet (audio-processor.js)
 * runs the same algorithm; keep the two in step.
 */
export class StreamResampler {
  readonly fromRate: number;
  readonly toRate: number;
  private readonly step: number;
  private readonly taps: Float32Array | null;
  private history: Float32Array;
  private carry = new Float32Array(0);
  private pos = 0;

  constructor(fromRate: number, toRate: number) {
    this.fromRate = fromRate;
    this.toRate = toRate;
    this.step = fromRate / toRate;
    this.taps = fromRate > toRate ? lowPassTaps(fromRate, toRate) : null;
    this.history = new Float32Array(this.taps ? this.taps.length - 1 : 0);
  }

  process(input: Float32Array): Float32Array {
    if (this.step === 1 || input.length === 0) return input;
    const x = this.taps ? this.filter(input) : input;

    const buf = new Float32Array(this.carry.length + x.length);
    buf.set(this.carry);
    buf.set(x, this.carry.length);

    const out = new Float32Array(Math.ceil(buf.length / this.step) + 1);
    let n = 0;
    let pos = this.pos;
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos);
      out[n++] = buf[i]! + (buf[i + 1]! - buf[i]!) * (pos - i);
      pos += this.step;
    }
    const keepFrom = Math.min(Math.floor(pos), buf.length);
    this.carry = buf.slice(keepFrom);
    this.pos = pos - keepFrom;
    return out.slice(0, n);
  }

  private filter(x: Float32Array): Float32Array {
    const h = this.taps!;
    const m = h.length - 1;
    const ext = new Float32Array(m + x.length);
    ext.set(this.history);
    ext.set(x, m);
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      let acc = 0;
      const base = i + m;
      for (let k = 0; k <= m; k++) acc += h[k]! * ext[base - k]!;
      y[i] = acc;
    }
    this.history = ext.slice(x.length);
    return y;
  }
}

/** Float32 [-1,1] → Int16 PCM (clamped), matching the worklet's quantization. */
export function floatToPcm16(chunk: Float32Array): Int16Array {
  const pcm16 = new Int16Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    const s = Math.max(-1, Math.min(1, chunk[i]!));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm16;
}

export interface AudioPipeline {
  close(): Promise<void>;
}

export async function createAudioPipeline(
  stream: MediaStream,
  workletUrlOverride: string | undefined,
  opts: AudioCaptureOptions,
  onFrame: (pcm16: ArrayBuffer) => void,
): Promise<AudioPipeline> {
  const audioCtx = new AudioContext();

  // Everything past the constructor can throw and context is never returned on a throw
  // so no caller can close it
  try {
    let blobUrl: string | null = null;
    const url = workletUrlOverride ?? (() => {
      const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
      blobUrl = URL.createObjectURL(blob);
      return blobUrl;
    })();

    try {
      await audioCtx.audioWorklet.addModule(url);
    } finally {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    }

    const source = audioCtx.createMediaStreamSource(stream);
    const workletNode = new AudioWorkletNode(audioCtx, "pcm-capture");
    workletNode.port.onmessage = (e: MessageEvent) => {
      const pcm16 = e.data as ArrayBuffer;
      onFrame(pcm16);
      opts.onAudioFrame?.(pcm16);
    };
    // The worklet runs on the audio thread; an unhandled throw can silently
    // kill stream with no main-thread signal, show so the caller
    // can log / show a toast / attempt restart.
    workletNode.onprocessorerror = (ev: Event) => {
      try {
        opts.onWorkletError?.(ev);
      } catch {}
    };
    // AudioContext can transition to "suspended" (autoplay, ios safari etc.)
    // Capture so the caller can surface it.
    audioCtx.onstatechange = () => {
      try {
        opts.onContextStateChange?.(audioCtx.state);
      } catch {}
    };
    source.connect(workletNode);

    return {
      async close() {
        try {
          workletNode.disconnect();
        } catch {}
        try {
          source.disconnect();
        } catch {}
        try {
          await audioCtx.close();
        } catch {}
      },
    };
  } catch (err) {
    try {
      await audioCtx.close();
    } catch {}
    throw err;
  }
}

export interface VideoPipeline {
  stop(): void;
}

export type SkipReason = "backpressure" | "blob" | "closed";

export function startVideoPipeline(
  video: HTMLVideoElement,
  opts: VideoCaptureOptions,
  getBufferedAmount: () => number,
  isOpen: () => boolean,
  onFrame: (jpeg: ArrayBuffer) => void,
  onSkipped: (reason: SkipReason) => void,
): VideoPipeline {
  const quality = opts.jpegQuality ?? 0.5;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth || opts.width || 1920;
  canvas.height = video.videoHeight || opts.height || 1080;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");

  let inflight = 0;

  const timer = setInterval(() => {
    if (!isOpen()) {
      onSkipped("closed");
      return;
    }
    if (inflight >= MAX_INFLIGHT_ENCODES) {
      onSkipped("backpressure");
      return;
    }
    if (getBufferedAmount() > VIDEO_BACKPRESSURE_BYTES) {
      onSkipped("backpressure");
      return;
    }
    inflight++;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          inflight--;
          onSkipped("blob");
          return;
        }
        if (!isOpen()) {
          inflight--;
          onSkipped("closed");
          return;
        }
        blob
          .arrayBuffer()
          .then(onFrame)
          .catch(() => onSkipped("blob"))
          .finally(() => {
            inflight--;
          });
      },
      "image/jpeg",
      quality,
    );
  }, VIDEO_SEND_INTERVAL_MS);

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
