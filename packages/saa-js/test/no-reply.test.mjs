// noReply: the turn's server timestamp echoed as received, the optional reason, and nothing sent or queued
// when there is no timestamp or no open socket. No network: the client's socket is replaced with a recording fake.
import { test } from "node:test";
import assert from "node:assert/strict";

import { AttentionClient } from "../dist/index.js";

function fakeSocket(readyState = 1) {
  const sent = [];
  return { readyState, send: (s) => sent.push(JSON.parse(s)), sent };
}

function turnReady(c, ts) {
  let got = null;
  const off = c.on("turnReady", (e) => { got = e; });
  const b64 = Buffer.from(new Int16Array([1, -2]).buffer).toString("base64");
  c.handleServerMessage({ type: "turn_ready", audio_base64: b64, duration: 1.5, server_turn_ready_ts_ms: ts });
  off();
  return got;
}

test("sends the turn's timestamp exactly as received, with the reason", () => {
  const c = new AttentionClient({ url: "ws://x/ws" });
  const ws = fakeSocket();
  c.ws = ws; // private in TS, plain property at runtime
  const turn = turnReady(c, 1764636165838.412);
  assert.equal(c.noReply(turn.serverTurnReadyTsMs, "empty_transcript"), true);
  assert.deepEqual(ws.sent, [{ action: "no_reply", turn_ts_ms: 1764636165838.412, reason: "empty_transcript" }]);
});

test("leaves the reason out when none is given", () => {
  const c = new AttentionClient({ url: "ws://x/ws" });
  const ws = fakeSocket();
  c.ws = ws;
  assert.equal(c.noReply(1764636165838.5), true);
  assert.deepEqual(ws.sent, [{ action: "no_reply", turn_ts_ms: 1764636165838.5 }]);
});

test("a turn without a timestamp (older server) sends nothing", () => {
  const c = new AttentionClient({ url: "ws://x/ws" });
  const ws = fakeSocket();
  c.ws = ws;
  const turn = turnReady(c, undefined);
  assert.equal(turn.serverTurnReadyTsMs, null);
  assert.equal(c.noReply(turn.serverTurnReadyTsMs, "gate"), false);
  assert.equal(c.noReply(Number.NaN), false);
  assert.deepEqual(ws.sent, []);
});

test("a closed socket sends nothing, and nothing goes out after a reconnect", () => {
  const c = new AttentionClient({ url: "ws://x/ws" });
  const closed = fakeSocket(3);
  c.ws = closed;
  assert.equal(c.noReply(1764636165838.412, "stt_error"), false);
  assert.equal(c.noReply(1764636165838.412), false);
  assert.deepEqual(closed.sent, []);
  const reopened = fakeSocket();
  c.ws = reopened; // a new socket after reconnecting: no queued no_reply
  assert.deepEqual(reopened.sent, []);
});
