# attenlabs-saa

Python SDK for [Attention Labs](https://attentionlabs.ai) real-time selective auditory attention.

Every voice pipeline has the same problem: the microphone hears everything, but your ASR should only process speech directed at the device. Wake words solve this with a rigid trigger phrase. SAA solves it without one, classifying every audio frame as **silent**, **human-directed**, or **device-directed** and routing only what matters.

`attenlabs-saa` is a thin Apache-2.0 client: it captures and encodes your mic and webcam locally and streams them to the hosted SAA inference server over WebSocket, where the addressee model runs. It emits typed events back, attention predictions, voice activity, conversation state, and ready-to-forward speech audio. The pipeline is **audio in, addressee gate, only addressed audio out**. It is model-agnostic and drop-in: LLM routing is left to you.

## Sign up

Get your API key in the dashboard at [attentionlabs.ai/dashboard](https://attentionlabs.ai/dashboard/).

**You need your API key for this project to work**

## Install

```bash
pip install attenlabs-saa            # wire only — numpy + websocket-client
pip install attenlabs-saa[capture]   # + mic and camera capture
```

Requires Python 3.10+.

The base install is the WebSocket client and nothing else, so it drops into a headless container without OpenCV or PortAudio. Add the capture stack only if you want the SDK to open your devices for you: `[mic]` pulls `sounddevice`, `[camera]` pulls `opencv-python`, `[capture]` pulls both. If you already own the mic (an existing pipeline, a Twilio stream, a browser socket), stay on the base install and push frames in with [`feed_audio()` / `feed_video()`](#feeding-external-audio-and-video). Both are imported on first use, so a missing one is an error at `start()` naming the extra, never at `import saa`.

## Quickstart

```python
import time
from saa import AttentionClient

client = AttentionClient(token="your-token")

@client.on_prediction
def _(event):
    label = {0: "silent", 1: "human", 2: "device"}.get(event.cls, "?")
    print(f"{label}  {event.confidence:.0%}  faces={event.num_faces}  src={event.source}")

@client.on_turn_ready
def _(turn):
    # turn.audio_base64, base64 PCM16 @ 16 kHz mono, ready for OpenAI Realtime / any LLM
    # turn.audio_pcm16, same audio as np.int16 array
    print(f"turn ready ({turn.duration_sec:.2f}s)")

@client.on_error
def _(event):
    print(f"ERROR: {event.title}: {event.message}")

client.start()
try:
    while True:
        time.sleep(0.1)
except KeyboardInterrupt:
    client.stop()
```

Run `client.start()` and you'll see live `silent` / `human` / `device` predictions stream from your own mic in seconds — all you need is your API key (the `token=` argument above). A full CLI demo wiring SAA + OpenAI Realtime lives at [**saa-py-demo**](https://github.com/attenlabs/saa-py-demo).

---

## API

### `AttentionClient`

```python
from saa import AttentionClient, CameraConfig, MicConfig

client = AttentionClient(
    token="...",                    # API key, sent as WS subprotocol
    url=None,                      # Server URL (default: https://broker.attentionlabs.ai)
    video=CameraConfig(),          # Webcam config
    audio=MicConfig(),             # Mic config
    initial_threshold=0.7,         # Device-class confidence threshold (0..1)
    enable_audio=True,             # Set False to skip mic capture
    enable_video=True,             # Set False to skip webcam capture
    server_profile=None,           # Override server profile; auto "audio_only" when enable_video=False
    auto_reconnect=True,           # Auto-reconnect with backoff after a retriable drop
    utterance_handling=False,      # Opt into per-utterance transcripts + addressee verdicts
    interrupts=False,              # Ask for barge-in (`interrupt` events); see Barge-in
)
```

### Configuration

#### `MicConfig`

| field      | type                    | default | notes                                      |
| ---------- | ----------------------- | ------- | ------------------------------------------ |
| `device`   | `int \| str \| None`   | `None`  | Device index, name, or `None` for system default |
| `channels` | `int`                   | `1`     | Number of input channels                   |

#### `CameraConfig`

| field          | type  | default | notes                         |
| -------------- | ----- | ------- | ----------------------------- |
| `device_index` | `int` | `0`     | Webcam device index           |
| `width`        | `int` | `1920`  | Capture width                 |
| `height`       | `int` | `1080`  | Capture height                |
| `jpeg_quality` | `int` | `50`    | JPEG compression quality 0-100 |

### Methods

| method                       | description |
| ---------------------------- | ----------- |
| `start()`                    | Probes the camera, opens the WebSocket, acquires mic + camera, starts capture threads. Non-blocking. Raises on handshake failure. |
| `stop()`                     | Tears down capture, joins threads, closes WebSocket. |
| `mute()`                     | Signals the server to stop feeding your speech to the turn/VAD pipeline |
| `unmute()`                   | Resumes server-side turn/VAD processing. |
| `mark_responding(bool)`      | Tell the server an LLM response is in flight. Server stops emitting predictions while `True`. |
| `no_reply(turn_ts_ms, reason=None)` | No reply will play for this turn: pass its `turn.server_turn_ready_ts_ms`. The server stops holding the user's next utterance for it. Returns `False` when not sent. |
| `set_threshold(value: float)` | Update device-class confidence threshold (0..1). Server acks via `config` event. |
| `add_assistant_turn(text)`   | Utterance handling: feed back what the assistant said, as spoken. Returns `False` when the socket is not open. |
| `set_utterance_threshold(value)` | Utterance handling: the one-sided class-1 decision threshold (0..1]. Server acks via `utterance_config`. |
| `clear_utterance_history()`  | Utterance handling: forget the dialogue history (new conversation). |
| `feed_audio(audio, *, sample_rate=16000)` | Stream audio captured by another stack instead of the SDK's own mic. Requires `enable_audio=False`. See [Feeding external audio and video](#feeding-external-audio-and-video). |
| `feed_video(frame)` | Push an externally-captured frame instead of the SDK's own camera. Requires `enable_video=False`. Accepts pre-encoded JPEG `bytes` or a raw `np.ndarray` (BGR, JPEG-encoded internally). See [Feeding external audio and video](#feeding-external-audio-and-video). |

When `enable_video=True` but the camera can't be opened (missing device, or one held by another app), `start()` continues audio-only if `enable_audio=True`, and emits an `error` with `kind="environment"` and `title="Camera unavailable"`. The original `enable_video` request is restored on the next `start()`, so a later session retries video.

If the server gets no video for more than 15 s while audio is flowing, on a profile that needs video, it closes the session with code 1011 and reason `"video stall"`. It stops the camera, drops `feed_video()` frames, and reconnects with `server_profile="audio_only"`, even over an explicit `server_profile`. The next `start()` asks for video again.

### Feeding external audio and video

When another stack already owns the microphone, an ElevenLabs / OpenAI Realtime `AudioInterface` tap, a Twilio media stream, a game engine, construct the client with `enable_audio=False` and push frames in with `feed_audio()` instead of letting the SDK open its own mic:

```python
client = AttentionClient(token="...", enable_audio=False, enable_video=False)
client.start()                       # opens the WebSocket; captures nothing itself

# in your existing audio callback (any chunk size, mono):
client.feed_audio(pcm_chunk)         # bytes (int16 LE), np.int16, or np.float32 [-1, 1]
```

`feed_audio` accepts arbitrary chunk sizes and re-chunks internally to the wire's 100 ms blocks; pass `sample_rate=` if your audio isn't already 16 kHz and it'll resample. Calling it while `enable_audio=True` raises (that would double the audio source). A runnable ElevenLabs Conversational AI example lives in [`saa-sdk/examples/elevenlabs`](https://github.com/attenlabs/saa-sdk/tree/dev/examples/elevenlabs).

Frames work the same way, construct with `enable_video=False` and push with `feed_video()`. Pass `server_profile="default"` as well: `enable_video=False` on its own selects the `audio_only` server profile, which ignores the frames.

```python
client = AttentionClient(token="...", enable_video=False, server_profile="default")
client.start()

# in your frame callback, pre-encoded JPEG bytes, or a raw BGR np.ndarray:
client.feed_video(jpeg_bytes)        # bytes / bytearray / memoryview, sent as-is
client.feed_video(bgr_frame)         # np.ndarray, JPEG-encoded at CameraConfig.jpeg_quality
```

Then keep frames coming: a session on that profile that gets no video for more than 15 s is closed (see above). Calling `feed_video` while `enable_video=True` raises. Mix freely: the internal mic with external frames (`enable_video=False`, `server_profile="default"`), or `enable_audio=False` + `feed_audio()` while the SDK still grabs camera frames.

### Events

Register handlers with decorators. All callbacks fire on internal threads, keep them fast or hand work off to your own thread.

```python
@client.on_prediction
def handle(event):
    ...
```

| decorator             | payload                                                                  | fires when                              |
| --------------------- | ------------------------------------------------------------------------ | --------------------------------------- |
| `@on_connected`       | none                                                                        | WebSocket opens                         |
| `@on_started`         | `StartedEvent` (listeners without a parameter still work)                | Server has loaded the model             |
| `@on_warmup_complete` | none                                                                        | Model warmed up and producing predictions |
| `@on_prediction`      | `PredictionEvent`                                                        | Each attention prediction               |
| `@on_vad`             | `VadEvent`                                                               | Voice activity update                   |
| `@on_state`           | `StateEvent`                                                             | Conversation state transition           |
| `@on_turn_ready`      | `TurnReadyEvent`                                                         | Complete user turn ready to forward     |
| `@on_config`          | `ConfigEvent`                                                            | Server acks a threshold change          |
| `@on_stats`           | `StatsEvent`                                                             | Every ~10s with connection health       |
| `@on_interrupt`       | `InterruptEvent`                                                         | User is barging in mid-LLM-response     |
| `@on_interrupts_off`  | `InterruptsOffEvent`                                                     | Server turned barge-in off for the session |
| `@on_interjection`    | `InterjectionEvent`                                                      | Proactive AI volunteer after humans go quiet |
| `@on_utterance_ended` | `UtteranceEndedEvent`                                                    | One finished utterance with transcript + addressee verdict (opt-in) |
| `@on_utterance_config` | `UtteranceConfigEvent`                                                  | After `started` for opted-in sessions, and after `set_utterance_threshold` |
| `@on_error`           | `AttentionErrorEvent`                                                    | Connection, auth, or server error       |
| `@on_disconnected`    | `DisconnectedEvent`                                                      | WebSocket closes                        |
| `@on_reconnecting`    | `ReconnectingEvent`                                                      | Before each auto-reconnect attempt      |
| `@on_reconnected`     | `ReconnectedEvent`                                                       | Auto-reconnect succeeded                |

### Event types

#### `StartedEvent`

```python
session_id: str | None   # the server's session id; None when it sent none
interrupts: bool | None  # whether this session got barge-in; None from servers that predate the field
```

Passed to `@on_started` listeners that take an argument. Listeners written without one (before 0.10.0) keep being called without it.

#### `PredictionEvent`

```python
cls: int            # 0 = silent, 1 = human-directed, 2 = device-directed
confidence: float   # 0..1
source: str         # "model" | "rules" | "ai_responding"
num_faces: int      # faces detected in frame
responding: bool    # True while the AI is mid-playback
```

#### `VadEvent`

```python
probability: float  # VAD probability 0..1
is_speech: bool     # whether speech was detected
```

#### `StateEvent`

```python
state: ConversationState  # "listening" | "sending" | "cancelled" | "idle"
```

#### `TurnReadyEvent`

```python
audio_pcm16: np.ndarray   # int16 array @ 16 kHz mono
audio_base64: str          # same audio as base64, ready for OpenAI Realtime, etc.
duration_sec: float        # duration in seconds
frames: list[TurnFrame]    # JPEG stills, empty unless the server has frames_per_turn > 0
context: str | None        # e.g. "interjection_follow_up"; None for normal turns
server_turn_ready_ts_ms: float | None  # the server's stamp for this turn, for no_reply(); None from older servers
```

#### `ConfigEvent`

```python
model_class2_threshold: float  # server-confirmed threshold
```

#### `StatsEvent`

```python
rtt_ms: float | None  # round-trip latency in ms
sent_video: int        # total video frames sent
skipped_video: int     # total video frames skipped
sent_audio: int        # total audio chunks sent
uptime_s: float        # connection uptime in seconds
```

#### `InterruptEvent`

```python
fade_ms: int        # suggested fade duration (ms) before stopping playback
confidence: float   # raw model confidence of the class-2 prediction that fired
```

Fires when the server detects the user trying to take the turn back while
the LLM is mid-response. The server has already moved its state machine to
`listening` and pre-rolled the user's recent audio into the next turn, the
following `turn_ready` event will carry the actual barge-in question. The
consumer's job is to (a) fade and stop its local LLM playback over
`fade_ms`, (b) cancel any in-flight LLM response, and (c) re-open the mic
immediately (do not wait for the fade to finish, or the user's continued
speech is dropped for the duration of the fade).

#### `InterruptsOffEvent`

```python
reason: str  # "loop_breaker": repeated interrupts on the assistant's own voice
```

The server turned barge-in off for the rest of the session. See [Asking for barge-in](#asking-for-barge-in).

#### `InterjectionEvent`

```python
reason: str                # why the volunteer fired
audio_pcm16: np.ndarray    # int16 array @ 16 kHz mono (recent conversation audio)
audio_base64: str          # same audio as base64
duration_sec: float        # duration in seconds
```

Fires when humans chat and then go quiet, so the agent can volunteer a brief
check-in. Hand `audio_base64` to your LLM as context for the volunteer prompt.

#### `UtteranceEndedEvent`

```python
seq: int                       # per-session utterance counter
text: str                      # the transcript
prediction: int | None         # 1 aimed at a person, 2 aimed at the device, None if the classifier failed open
confidence: float | None       # probability of the predicted class
decision: str                  # "respond" | "not_respond" (the server's one-sided threshold, see UtteranceConfigEvent)
reason: str                    # "scored" | "classifier_error"
start_s: float                 # session clock, seconds
end_s: float
truncated: bool                # hit the server's length cap; the text is a cut window
assistant_turns: int           # assistant turns in the scored history; 0 means none were fed back
preview: bool                  # True while the feature is in preview
latency_ms: int | None         # end of speech to this event, server side
audio_pcm16: np.ndarray | None # int16 @ 16 kHz mono; None when the server omits utterance audio
audio_base64: str | None
```

Opt in with `AttentionClient(..., utterance_handling=True)`. The classifier is conditioned on
the preceding dialogue and is unreliable without it, so feed back every assistant response, as
spoken, with `add_assistant_turn(text)`. This stream is independent of `turn_ready`; drive your
LLM from one or the other. The server delivers transcripts and does not retain them.

#### `UtteranceConfigEvent`

```python
enabled: bool
class1_threshold: float
preview: bool
reason: str | None             # set when enabled is False (mode_off, no_classifier, no_transcriber, unsupported)
```

#### `AttentionErrorEvent`

```python
title: str                  # error category ("Auth Failed", "Connection Stalled", etc.)
message: str                # human-readable message
detail: str | None = None   # technical detail
code: int | None = None     # WebSocket close code, if applicable
kind: str | None = None     # transport | auth | rate_limit | audio | video | server | environment
retriable: bool = False     # True if the SDK will (or you could) retry
```

#### `DisconnectedEvent`

```python
code: int        # WebSocket close code
reason: str      # close reason
was_clean: bool  # True if code == 1000
```

#### `ReconnectingEvent`

```python
attempt: int      # 1-based attempt counter
delay_s: float    # backoff delay before this attempt
last_code: int    # close code that triggered the reconnect
```

#### `ReconnectedEvent`

```python
attempts: int     # attempts it took to reconnect
```

---

## LLM integration

LLM routing is intentionally **not** part of the SDK. The `turn_ready` event hands you PCM16 audio, both as a NumPy array and as base64, forward it wherever you like.

When your LLM starts generating, call `mute()` + `mark_responding(True)` to suppress predictions during playback. When it finishes, `unmute()` + `mark_responding(False)`.

```python
from saa import AttentionClient

client = AttentionClient(token="...")

@client.on_turn_ready
def _(turn):
    # Forward to your LLM of choice
    your_llm.send(turn.audio_base64)

def on_llm_speaking():
    client.mute()
    client.mark_responding(True)

def on_llm_done():
    client.unmute()
    client.mark_responding(False)
```

Call `client.no_reply(turn.server_turn_ready_ts_ms, reason)` for any turn no reply will play for:

- the transcript is empty, or STT failed;
- your own filter withheld it (a text gate, an echo check);
- your reply failed, came back empty, or was cancelled before any audio played.

Call it as soon as you know, once per turn. Don't call it for turns you answer: `mark_responding(True)` does that. Without it, the server waits up to 5 s for a reply that never comes, and suppresses the user's next utterance meanwhile. `reason` is optional and only logged (`empty_transcript`, `stt_error`, `gate`, `echo_guard`, `llm_error`, `empty_reply`, `cancelled`). Nothing is sent, and `False` is returned, when the turn has no stamp (an older server) or the socket is closed; it is never queued for a reconnect.

### Barge-in (interrupt) handling

When the server detects the user trying to take the turn back while the
LLM is speaking, it fires `interrupt`. Wire it to a fade-and-cancel on
your LLM playback layer, then re-open the mic immediately:

```python
@client.on_interrupt
def _(event):
    # Fade your local LLM audio and cancel its in-flight response.
    your_llm.interrupt(event.fade_ms)
    # Re-open the mic immediately, do NOT wait for the fade to finish,
    # or the user's continued speech is dropped for the fade duration.
    client.unmute()
    client.mark_responding(False)
```

The server has already moved its state machine to `listening` and
pre-rolled the user's recent audio into the chunk accumulator by the time
this event arrives. The next `turn_ready` event will carry the user's
actual barge-in question. If nothing is said after the interrupt, the server
sends `state` `cancelled` instead, and your app can resume or repeat what it
was saying.

#### Asking for barge-in

Pass `interrupts=True` to ask for barge-in. The model serving the session
decides whether it gets it: some models give it only to sessions that ask,
others have it on either way. `started` says what this session got:

```python
client = AttentionClient(token="...", enable_video=False,
                         server_profile="instant_audio_only", interrupts=True)

@client.on_started
def _(started):
    print("barge-in on:", started.interrupts)  # None from servers that predate the field

@client.on_interrupts_off
def _(event):
    print("barge-in turned off:", event.reason)
```

- Ask only when the audio you send is echo-cancelled. The SDK's own mic
  doesn't cancel echo, so with speakers the assistant's own voice triggers
  interrupts: use headphones, or feed echo-cancelled audio with
  `feed_audio()`. After 3 interrupts on responses that had speech from their
  first second, the server turns barge-in off for the session and sends
  `interrupts_off` with `reason="loop_breaker"`.
- Without `interrupts=True` nothing changes.
- Barge-in reacts to any speech over the assistant, including side talk to
  another person; route the turn that follows through your own addressee
  check if that matters to you.

See [**saa-py-demo**](https://github.com/attenlabs/saa-py-demo) for a full working example with OpenAI Realtime.

## Threading model

The SDK manages these threads internally:

| thread             | purpose                            |
| ------------------ | ---------------------------------- |
| `saa-ws`           | WebSocket send/receive             |
| `saa-heartbeat`    | JSON pings every 5s, stats every 10s |
| `saa-camera-read`  | Drains frames off the webcam into a latest-frame buffer |
| `saa-camera-send`  | JPEG-encodes the latest frame and sends it at 4 fps (250 ms) |
| *(sounddevice)*    | Audio callback at native sample rate, resampled to 16 kHz |

Camera capture (when `enable_video=True`) runs as two threads — a reader and a sender — so a slow encode never stalls frame acquisition. Two more threads spawn transiently: `saa-reconnect` runs the backoff loop while auto-reconnecting, and `saa-clientlog` posts the HTTP-beacon fallback for `send_client_log()`.

All event callbacks fire on `saa-ws`, `saa-heartbeat`, or `saa-reconnect` (reconnect events). Don't block them, offload heavy work to your own thread.

## License

Apache-2.0
