// Barge-in opt-in: URL/body flag, the started payload, and the server turning interrupts off.
// No network: the client's socket is replaced with a recording fake.
import { test } from "node:test";
import assert from "node:assert/strict";

import { AttentionClient } from "../dist/index.js";
import { allocateBody, applyInterruptsToWsUrl } from "../dist/url.js";

function clientWithSocket(opts = {}) {
  const c = new AttentionClient({ url: "ws://x/ws", ...opts });
  const sent = [];
  c.ws = { readyState: 1, send: (s) => sent.push(JSON.parse(s)), sent }; // private in TS, plain property at runtime
  return { c, sent };
}

test("direct URL gets interrupts=1 only when asked, and keeps one already there", () => {
  assert.equal(applyInterruptsToWsUrl("ws://x/ws", false), "ws://x/ws");
  assert.equal(applyInterruptsToWsUrl("ws://x/ws", true), "ws://x/ws?interrupts=1");
  assert.equal(
    applyInterruptsToWsUrl("ws://x/ws?server_profile=instant_audio_only", true),
    "ws://x/ws?server_profile=instant_audio_only&interrupts=1",
  );
  assert.equal(applyInterruptsToWsUrl("ws://x/ws?interrupts=0", true), "ws://x/ws?interrupts=0");
});

test("allocate body carries interrupts beside the other selectors", () => {
  assert.equal(allocateBody(undefined, true, false, false), undefined);
  assert.deepEqual(JSON.parse(allocateBody(undefined, true, false, true)), { interrupts: true });
  assert.deepEqual(JSON.parse(allocateBody("instant_audio_only", true, true, true)), {
    server_profile: "instant_audio_only",
    utterance_handling: true,
    interrupts: true,
  });
  assert.deepEqual(JSON.parse(allocateBody("instant_audio_only", true)), { server_profile: "instant_audio_only" });
});

test("resolveWsUrl puts the flag on a direct URL with the profile", async () => {
  const c = new AttentionClient({ url: "wss://x/ws", serverProfile: "instant_audio_only", interrupts: true });
  const url = new URL(await c.resolveWsUrl()); // private in TS
  assert.equal(url.searchParams.get("server_profile"), "instant_audio_only");
  assert.equal(url.searchParams.get("interrupts"), "1");
  const off = new URL(await new AttentionClient({ url: "wss://x/ws" }).resolveWsUrl());
  assert.equal(off.searchParams.has("interrupts"), false);
});

test("broker mode posts interrupts in the allocate body", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ url: "wss://b/ws?ticket=t" }) };
  };
  try {
    const c = new AttentionClient({ url: "https://broker", serverProfile: "instant_audio_only", interrupts: true });
    assert.equal(await c.resolveWsUrl(), "wss://b/ws?ticket=t");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls[0].url, "https://broker/allocate");
  assert.deepEqual(JSON.parse(calls[0].init.body), { server_profile: "instant_audio_only", interrupts: true });
});

test("started carries what the session got", () => {
  const { c } = clientWithSocket({ interrupts: true });
  const got = [];
  c.on("started", (e) => got.push(e));
  c.handleServerMessage({ type: "started", session_id: "s1", interrupts: true });
  c.handleServerMessage({ type: "started", session_id: "s2" }); // a server that predates the field
  assert.deepEqual(got, [
    { sessionId: "s1", interrupts: true },
    { sessionId: "s2", interrupts: null },
  ]);
});

test("the loop breaker's config becomes interruptsOff, and a threshold config stays a config", () => {
  const { c } = clientWithSocket({ interrupts: true });
  const off = [];
  const cfg = [];
  c.on("interruptsOff", (e) => off.push(e));
  c.on("config", (e) => cfg.push(e));
  c.handleServerMessage({ type: "config", interrupts: false, reason: "loop_breaker" });
  c.handleServerMessage({ type: "config", model_class2_threshold: 0.7 });
  assert.deepEqual(off, [{ reason: "loop_breaker" }]);
  assert.deepEqual(cfg, [{ modelClass2Threshold: 0.7 }]);
});
