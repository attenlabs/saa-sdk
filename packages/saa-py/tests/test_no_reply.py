"""no_reply: the turn's server stamp echoed as received, the optional reason, and nothing sent or queued without a
stamp or an open socket. No network: the WS is a recording fake."""
from __future__ import annotations

import base64
import json

import numpy as np

from saa import AttentionClient


class _FakeWs:
    def __init__(self):
        self.sent: list[dict] = []

    def send(self, data):
        self.sent.append(json.loads(data))


def _open_client():
    c = AttentionClient(url="ws://x/ws")
    ws = _FakeWs()
    c._ws = ws
    c._ws_open.set()
    return c, ws


def _turn(c, ts):
    got = []
    c.on_turn_ready(got.append)
    b64 = base64.b64encode(np.array([1, -2], dtype="<i2").tobytes()).decode()
    msg = {"type": "turn_ready", "audio_base64": b64, "duration": 1.5}
    if ts is not None:
        msg["server_turn_ready_ts_ms"] = ts
    c._on_ws_message(c._ws, json.dumps(msg))
    return got[-1]


def test_echoes_the_stamp_exactly_with_the_reason():
    c, ws = _open_client()
    turn = _turn(c, 1764636165838.412)
    assert turn.server_turn_ready_ts_ms == 1764636165838.412
    assert c.no_reply(turn.server_turn_ready_ts_ms, "empty_transcript") is True
    assert ws.sent == [{"action": "no_reply", "turn_ts_ms": 1764636165838.412, "reason": "empty_transcript"}]


def test_reason_is_left_out_when_not_given():
    c, ws = _open_client()
    assert c.no_reply(1764636165838.5) is True
    assert ws.sent == [{"action": "no_reply", "turn_ts_ms": 1764636165838.5}]


def test_no_stamp_sends_nothing():
    c, ws = _open_client()
    turn = _turn(c, None)
    assert turn.server_turn_ready_ts_ms is None
    assert c.no_reply(turn.server_turn_ready_ts_ms, "gate") is False
    assert c.no_reply(float("nan")) is False and c.no_reply(True) is False
    assert c.no_reply(float("inf")) is False and c.no_reply(float("-inf")) is False
    assert ws.sent == []


def test_closed_socket_sends_nothing_and_queues_nothing():
    c, ws = _open_client()
    c._ws_open.clear()
    assert c.no_reply(1764636165838.412, "stt_error") is False
    c._ws_open.set()  # reconnected: nothing was queued
    assert ws.sent == []
