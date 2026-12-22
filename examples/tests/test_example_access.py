"""Who can start a billed session through the Twilio and Pipecat example servers.

    pip install pytest httpx -r examples/twilio/media_streams/requirements.txt
    pytest examples/tests
"""
import importlib.util
import json
import re
import sys
import time
import types
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

EXAMPLES = Path(__file__).resolve().parents[1]
CALL = {"CallSid": "CA1", "From": "+15550001111"}
HOST = "https://testserver"


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class FakeSaa:
    started = 0

    def __init__(self, **_):
        self.on_started_cb = None

    def __getattr__(self, name):
        if name.startswith("on_"):
            def register(fn):
                if name == "on_started":
                    self.on_started_cb = fn
                return fn
            return register
        return lambda *a, **k: None

    def start(self):
        type(self).started += 1
        self.on_started_cb()


@pytest.fixture
def twilio(monkeypatch):
    monkeypatch.setenv("SAA_API_KEY", "test")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "auth")
    monkeypatch.setenv("PUBLIC_HOSTNAME", "")
    for name in ("MAX_CONCURRENT_CALLS", "MAX_CALL_DURATION_SECONDS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setitem(sys.modules, "saa", types.SimpleNamespace(AttentionClient=FakeSaa))
    folder = EXAMPLES / "twilio" / "media_streams"
    monkeypatch.syspath_prepend(str(folder))
    FakeSaa.started = 0
    return _load(folder / "server.py", "twilio_example_server")


def _token(client, path="/voice", call=CALL):
    from twilio.request_validator import RequestValidator

    signature = RequestValidator("auth").compute_signature(HOST + path, call)
    reply = client.post(path, data=call, headers={"X-Twilio-Signature": signature})
    assert reply.status_code == 200
    return re.search(r'name="streamToken" value="([^"]+)"', reply.text).group(1)


def _start(call_sid="CA1", **custom):
    return {"event": "start", "start": {
        "streamSid": "MZ1", "callSid": call_sid, "customParameters": custom}}


def _refused(client, *frames):
    with client.websocket_connect("/twilio") as ws:
        for frame in frames:
            ws.send_json(frame)
        ws.send_json({"event": "stop"})
    assert FakeSaa.started == 0


@pytest.mark.parametrize("path", ["/voice", "/voice/outbound"])
def test_answered_call_starts_once_and_hides_the_token(twilio, path):
    seen = []

    class Bridge(twilio.LoggingBridge):
        async def open(self, ctx, *rest):
            seen.append(ctx.custom_parameters)

    twilio.set_bridge_factory(Bridge)
    client = TestClient(twilio.app, base_url=HOST)
    token = _token(client, path)
    with client.websocket_connect("/twilio") as ws:
        ws.send_json({"event": "connected"})
        ws.send_json(_start(streamToken=token, agent="a"))
        ws.send_json(_start(streamToken=token, agent="b"))
        ws.send_json({"event": "stop"})
    assert FakeSaa.started == 1
    assert seen == [{"agent": "a"}]


def test_stream_without_a_token_never_starts(twilio):
    _refused(TestClient(twilio.app, base_url=HOST), _start())


def test_stream_with_a_bad_token_never_starts(twilio):
    client = TestClient(twilio.app, base_url=HOST)
    token = _token(client)
    old = str(int(time.time()) - 1)
    _refused(client, _start(streamToken="x"))
    _refused(client, _start(streamToken="²9.é"))
    _refused(client, _start("CA2", streamToken=token))
    _refused(client, _start(streamToken=f"{old}.n.{twilio._stream_token_mac('CA1', old, 'n')}"))
    _refused(client, {"event": "start", "start": []})
    _refused(client, [], {"event": "start", "start": {"callSid": 1, "customParameters": [1]}})


def test_a_token_works_once(twilio):
    client = TestClient(twilio.app, base_url=HOST)
    token = _token(client)
    for _ in range(2):
        with client.websocket_connect("/twilio") as ws:
            ws.send_json(_start(streamToken=token))
            ws.send_json({"event": "stop"})
    assert FakeSaa.started == 1


def test_a_second_webhook_for_the_same_call_gets_its_own_token(twilio):
    client = TestClient(twilio.app, base_url=HOST)
    assert _token(client) != _token(client)


def test_slow_setup_cannot_exceed_the_call_limit_and_failures_free_the_slot(twilio, monkeypatch):
    import asyncio

    monkeypatch.setattr(twilio, "MAX_CONCURRENT_CALLS", 2)
    built = []

    async def broken_bridge():
        built.append(1)
        await asyncio.sleep(0.2)
        raise RuntimeError("setup failed")

    class Socket:
        headers = {}

        def __init__(self, frame):
            self.frame, self.closed = frame, None

        async def accept(self, **_):
            pass

        async def receive_text(self):
            return self.frame

        async def close(self, code):
            self.closed = code

    monkeypatch.setattr(twilio, "_make_bridge", broken_bridge)
    client = TestClient(twilio.app, base_url=HOST)
    sockets = [Socket(json.dumps(_start(f"CA{i}", streamToken=_token(client, call={"CallSid": f"CA{i}"}))))
               for i in range(5)]

    async def all_at_once():
        await asyncio.gather(*(twilio.twilio_media_stream(s) for s in sockets), return_exceptions=True)

    asyncio.run(all_at_once())
    assert len(built) == 2 and [s.closed for s in sockets].count(1013) == 3
    assert twilio._AGGREGATE_STATS["calls_active"] == 0


def test_silent_stream_is_dropped(twilio, monkeypatch):
    monkeypatch.setattr(twilio, "START_TIMEOUT_SECONDS", 0.2)
    client = TestClient(twilio.app, base_url=HOST)
    with client.websocket_connect("/twilio") as ws:
        ws.send_json({"event": "connected"})
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_text()
    assert closed.value.code == 1008


def test_unsigned_webhook_gets_no_token(twilio):
    assert TestClient(twilio.app, base_url=HOST).post("/voice", data=CALL).status_code == 403


def test_call_limits_are_on_by_default(twilio):
    assert twilio.MAX_CONCURRENT_CALLS == 10
    assert twilio.MAX_CALL_DURATION_SECONDS == 3600


@pytest.fixture
def pipecat(monkeypatch):
    monkeypatch.setenv("SAA_API_KEY", "test")
    monkeypatch.setenv("DAILY_API_KEY", "abcd-secret-wxyz")
    monkeypatch.setenv("OPENAI_API_KEY", "")
    monkeypatch.setenv("DEMO_HOSTNAME", "demo.example")
    started = []

    async def start(**kwargs):
        started.append(kwargs)
        return types.SimpleNamespace(agent_identity="agent", session_id="s")

    monkeypatch.setitem(sys.modules, "saa_pipecat_client", types.SimpleNamespace(
        attention_agent_token=lambda **_: "t", start_attention_session=start))
    server = _load(EXAMPLES / "pipecat" / "web" / "token_server.py", "pipecat_example_server")
    server.started = started
    return server


def _daily(monkeypatch, server, status=200):
    def handle(request):
        name = json.loads(request.content).get("name", "")
        return httpx.Response(status, json={
            "name": name, "url": f"https://x.daily.co/{name}", "token": "t", "info": "daily detail"})

    client = httpx.AsyncClient
    monkeypatch.setattr(server, "httpx", types.SimpleNamespace(
        Response=httpx.Response,
        AsyncClient=lambda **_: client(transport=httpx.MockTransport(handle))))


@pytest.mark.parametrize("headers", [
    {"Sec-Fetch-Site": "same-origin", "Origin": "https://public.example"},
    {"Origin": "http://localhost"},
    {"Host": "192.168.1.5:8000", "Origin": "http://192.168.1.5:8000"},
    {"Host": "[::1]:8000", "Origin": "http://[::1]:8000"},
    {"Host": "demo.example", "Sec-Fetch-Site": "same-origin"},
    {},
])
def test_own_page_starts_a_session_in_an_unguessable_room(pipecat, monkeypatch, headers):
    _daily(monkeypatch, pipecat)
    client = TestClient(pipecat.app, base_url="http://localhost")
    rooms = {client.post("/session", headers=headers).json()["room_url"] for _ in range(2)}
    assert len(rooms) == 2 and all(re.search(r"saa-demo-[0-9a-f]{16}$", r) for r in rooms)


@pytest.mark.parametrize("method", ["GET", "POST"])
@pytest.mark.parametrize("headers", [
    {"Sec-Fetch-Site": "cross-site", "Origin": "https://evil.example"},
    {"Sec-Fetch-Site": "same-site"},
    {"Origin": "https://evil.example"},
    {"Origin": "null"},
    {"Host": "evil.example:8000", "Origin": "http://evil.example:8000", "Sec-Fetch-Site": "same-origin"},
    {"Host": "a{b.example:8000", "Sec-Fetch-Site": "same-origin"},
    {"Host": "a`b.example", "Origin": "http://a`b.example"},
    {"Host": "[bad", "Sec-Fetch-Site": "same-origin"},
    {"Host": "", "Sec-Fetch-Site": "same-origin"},
])
def test_another_website_cannot_start_a_session(pipecat, monkeypatch, method, headers):
    _daily(monkeypatch, pipecat)
    reply = TestClient(pipecat.app, base_url="http://localhost").request(method, "/session", headers=headers)
    assert pipecat.started == [] and reply.status_code in (403, 404, 405)
    assert "access-control-allow-origin" not in reply.headers


def test_daily_error_keeps_the_key_out_of_the_browser(pipecat, monkeypatch):
    _daily(monkeypatch, pipecat, status=401)
    client = TestClient(pipecat.app, base_url="http://localhost")
    for text in (client.post("/session").text, client.get("/session").text):
        assert "abcd" not in text and "wxyz" not in text and "daily detail" not in text
