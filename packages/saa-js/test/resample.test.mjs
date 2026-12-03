// Resampling to the wire's 16 kHz, for the capture worklet and for feedAudio().
//
// Both used to resample each chunk on its own and drop the remainder: at 48 kHz
// the worklet sent 42 samples per 128-sample render quantum, 15,750 samples a
// second labelled as 16,000, with a gap at every block and no anti-alias
// filter. These tests pin the fix: exact rate whatever the chunk sizes, no gaps,
// and content above 8 kHz filtered out instead of folding back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { StreamResampler, floatToPcm16 } from "../dist/capture.js";
import { AttentionClient } from "../dist/index.js";

const sine = (freq, rate, n, amp = 0.5) =>
  Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate));

function concat(parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function inChunks(resampler, input, size) {
  const parts = [];
  for (let i = 0; i < input.length; i += size) parts.push(resampler.process(input.subarray(i, i + size)));
  return concat(parts);
}

const rms = (x, from = 0) => {
  let sum = 0;
  for (let i = from; i < x.length; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / (x.length - from));
};

// ---- StreamResampler (feedAudio) ----------------------------------------------

test("the output rate is exact whatever the chunk sizes", () => {
  for (const [rate, size] of [[48000, 128], [48000, 441], [44100, 128], [44100, 1000], [96000, 128], [8000, 160]]) {
    const out = inChunks(new StreamResampler(rate, 16000), new Float32Array(rate * 10), size);
    assert.ok(Math.abs(out.length - 160000) <= 2, `${rate} Hz in ${size}-sample chunks gave ${out.length} samples for 10 s`);
  }
});

test("a tone comes through intact, with no gaps at chunk boundaries", () => {
  for (const rate of [48000, 44100]) {
    const resampler = new StreamResampler(rate, 16000);
    const out = inChunks(resampler, sine(440, rate, rate * 2), 128);
    const step = rate / 16000;
    const delay = (resampler.taps.length - 1) / 2; // linear-phase filter delay, input samples
    let worst = 0;
    for (let j = 200; j < out.length; j++) {
      const ideal = 0.5 * Math.sin((2 * Math.PI * 440 * (j * step - delay)) / rate);
      worst = Math.max(worst, Math.abs(out[j] - ideal));
    }
    assert.ok(worst < 0.003, `${rate} Hz: worst error ${worst}`);
  }
});

test("content above the output Nyquist is filtered out instead of folding back", () => {
  for (const [rate, freq] of [[48000, 12000], [48000, 9000], [44100, 10000]]) {
    const out = inChunks(new StreamResampler(rate, 16000), sine(freq, rate, rate), 128);
    assert.ok(rms(out, 200) < 0.005, `${freq} Hz at ${rate} Hz left rms ${rms(out, 200)}`);
  }
});

test("16 kHz passes through untouched", () => {
  const input = sine(440, 16000, 1600);
  assert.equal(new StreamResampler(16000, 16000).process(input), input);
});

// ---- the capture worklet --------------------------------------------------------

function loadWorklet(rate) {
  const posted = [];
  let Processor;
  const scope = vm.createContext({
    sampleRate: rate,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (buffer) => posted.push(new Int16Array(buffer)) };
      }
    },
    registerProcessor: (_name, cls) => {
      Processor = cls;
    },
    Float32Array,
    Int16Array,
  });
  vm.runInContext(readFileSync(new URL("../src/audio-processor.js", import.meta.url), "utf8"), scope);
  return { processor: new Processor(), posted };
}

function playQuanta(processor, input) {
  for (let i = 0; i + 128 <= input.length; i += 128) processor.process([[input.subarray(i, i + 128)]]);
}

test("the worklet sends 16,000 samples a second at 48 kHz and 44.1 kHz", () => {
  for (const rate of [48000, 44100]) {
    const { processor, posted } = loadWorklet(rate);
    playQuanta(processor, sine(440, rate, rate * 10));
    // 10 s is 100 frames of 1,600. The old code sent 98 at 48 kHz.
    assert.ok(posted.length >= 99 && posted.length <= 100, `${rate} Hz: ${posted.length} frames in 10 s`);
    assert.ok(posted.every((frame) => frame.length === 1600));
  }
});

test("the worklet matches StreamResampler sample for sample", () => {
  const input = sine(440, 48000, 48000);
  const { processor, posted } = loadWorklet(48000);
  playQuanta(processor, input);
  const reference = floatToPcm16(inChunks(new StreamResampler(48000, 16000), input, 128));
  assert.ok(posted.length >= 9);
  for (let f = 0; f < posted.length; f++) {
    assert.deepEqual(posted[f], reference.subarray(f * 1600, (f + 1) * 1600), `frame ${f}`);
  }
});

test("at 16 kHz the worklet passes samples straight through", () => {
  const { processor, posted } = loadWorklet(16000);
  const input = sine(440, 16000, 16000);
  playQuanta(processor, input);
  assert.equal(posted.length, 10);
  assert.deepEqual(posted[0], floatToPcm16(input.subarray(0, 1600)));
});

// ---- feedAudio end to end ---------------------------------------------------------

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = FakeWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

test("feedAudio at 48 kHz in 128-sample chunks sends 16 kHz exactly", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  try {
    const client = new AttentionClient({ url: "ws://test.local/ws", enableAudio: false, enableVideo: false });
    const started = client.start();
    for (let i = 0; i < 100 && FakeWebSocket.instances.length === 0; i++) await Promise.resolve();
    const socket = FakeWebSocket.instances.at(-1);
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen?.();
    await started;

    const input = sine(440, 48000, 48000 * 10);
    for (let i = 0; i < input.length; i += 128) client.feedAudio(input.subarray(i, i + 128), 48000);
    const audioFrames = socket.sent.filter((m) => typeof m !== "string");
    // 10 s is 100 frames of 1,600 samples. The old per-chunk resampling sent 98.
    assert.ok(audioFrames.length >= 99 && audioFrames.length <= 100, `${audioFrames.length} frames`);
    await client.stop();
  } finally {
    globalThis.WebSocket = previous;
  }
});
