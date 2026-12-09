"""Barge-in opt-in: the URL/body flag, the started payload, and the server turning interrupts off.

Mirrors saa-js's test/interrupts.test.mjs. No network: the broker POST is stubbed and
messages go straight to the dispatcher.
"""
from __future__ import annotations

import json
import urllib.request

from saa import AttentionClient, ConfigEvent, InterruptsOffEvent, StartedEvent


def _dispatch(c, msg: dict):
    c._on_ws_message(None, json.dumps(msg))


def test_direct_url_gets_interrupts_1_only_when_asked_and_keeps_one_already_there():
    assert AttentionClient(url="ws://x/ws")._resolve_ws_url_inner() == "ws://x/ws"
    assert AttentionClient(url="ws://x/ws", interrupts=True)._resolve_ws_url_inner() == "ws://x/ws?interrupts=1"
    url = AttentionClient(url="wss://x/ws", server_profile="instant_audio_only", interrupts=True)._resolve_ws_url_inner()
    assert url == "wss://x/ws?server_profile=instant_audio_only&interrupts=1"
    url = AttentionClient(url="ws://x/ws", utterance_handling=True, interrupts=True)._resolve_ws_url_inner()
    assert url == "ws://x/ws?utterance_handling=1&interrupts=1"
    # the caller's own value stays, even alongside a profile the SDK adds
    assert AttentionClient(url="ws://x/ws?interrupts=0", interrupts=True)._resolve_ws_url_inner() \
        == "ws://x/ws?interrupts=0"
    url = AttentionClient(url="ws://x/ws?interrupts=0", enable_video=False, interrupts=True)._resolve_ws_url_inner()
    assert url == "ws://x/ws?interrupts=0&server_profile=audio_only"


def test_broker_body_carries_interrupts_beside_the_other_selectors(monkeypatch):
    bodies: list[bytes] = []

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"url": "wss://b/ws?ticket=t"}).encode()

    def fake_urlopen(req, timeout=None):
        bodies.append(req.data)
        return _Resp()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    assert AttentionClient(url="https://broker", token="t", interrupts=True)._resolve_ws_url_inner() \
        == "wss://b/ws?ticket=t"
    AttentionClient(url="https://broker", token="t", server_profile="instant_audio_only",
                    utterance_handling=True, interrupts=True)._resolve_ws_url_inner()
    AttentionClient(url="https://broker", token="t")._resolve_ws_url_inner()
    assert json.loads(bodies[0]) == {"interrupts": True}
    assert json.loads(bodies[1]) == {"server_profile": "instant_audio_only", "utterance_handling": True,
                                     "interrupts": True}
    assert bodies[2] == b""  # legacy empty body unchanged


def test_started_passes_what_the_session_got_to_listeners_that_take_it():
    c = AttentionClient(url="ws://x/ws", interrupts=True)
    got: list[StartedEvent] = []
    bare: list[bool] = []
    star: list[tuple] = []
    c.on_started(got.append)
    c.on_started(lambda *args: star.append(args))

    @c.on_started
    def _():  # a listener written for 0.9.x, without a parameter
        bare.append(True)

    _dispatch(c, {"type": "started", "session_id": "s1", "interrupts": True})
    _dispatch(c, {"type": "started", "session_id": "s2"})  # a server that predates the field
    _dispatch(c, {"type": "started", "interrupts": "yes"})  # junk is not a bool
    assert got == [StartedEvent("s1", True), StartedEvent("s2", None), StartedEvent(None, None)]
    assert star == [(e,) for e in got]
    assert bare == [True, True, True]


def test_the_loop_breakers_config_becomes_interrupts_off_and_a_threshold_config_stays_config():
    c = AttentionClient(url="ws://x/ws", interrupts=True)
    off: list[InterruptsOffEvent] = []
    cfg: list[ConfigEvent] = []
    c.on_interrupts_off(off.append)
    c.on_config(cfg.append)
    _dispatch(c, {"type": "config", "interrupts": False, "reason": "loop_breaker"})
    _dispatch(c, {"type": "config", "model_class2_threshold": 0.7})
    _dispatch(c, {"type": "config", "interrupts": False})  # no reason given
    assert off == [InterruptsOffEvent(reason="loop_breaker"), InterruptsOffEvent(reason="")]
    assert cfg == [ConfigEvent(model_class2_threshold=0.7)]
    assert c.threshold == 0.7
