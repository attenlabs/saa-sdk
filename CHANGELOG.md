# Changelog

Notable changes to the SAA packages in this repository. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); each package is versioned independently.

Published registries:

- [`@attenlabs/saa-js`](https://www.npmjs.com/package/@attenlabs/saa-js) on npm
- [`attenlabs-saa`](https://pypi.org/project/attenlabs-saa/) on PyPI
- [`saa-livekit-client`](https://pypi.org/project/saa-livekit-client/) on PyPI
- [`saa-pipecat-client`](https://pypi.org/project/saa-pipecat-client/) on PyPI

## 2026-12-09

### `attenlabs-saa` 0.10.0 · `@attenlabs/saa-js` 0.9.0

- **`noReply(turnTsMs, reason?)`** (`no_reply(turn_ts_ms, reason=None)`): tell SAA that no reply will play for a turn (an empty transcript, an STT error, your own filter, or a reply that failed or was cancelled before any audio), echoing the turn's `serverTurnReadyTsMs` (`server_turn_ready_ts_ms`). SAA then stops holding the user's next utterance for that turn, instead of waiting up to 5 s. It returns `false` without sending for a turn with no timestamp (older servers) or a closed socket, and is never queued for a reconnect.
- `attenlabs-saa`: `TurnReadyEvent.server_turn_ready_ts_ms`, the turn's stamp for `no_reply()` (`None` from servers that predate it). `@attenlabs/saa-js` already carries it as `serverTurnReadyTsMs`.
- **Barge-in, opt-in:** `interrupts: true` (`interrupts=True`) asks the server for `interrupt` events when the user talks over the assistant. In direct mode it adds `interrupts=1` to the socket URL (an `interrupts` already in the URL is kept); in broker mode it adds `interrupts: true` to the `/allocate` body. The model serving the session decides whether it gets it. Ask only on echo-cancelled audio.
- **`started` says what the session got:** `{ sessionId, interrupts }` in JS. In Python it is a `StartedEvent` with `session_id` and `interrupts`, passed to `on_started` listeners that take an argument. `interrupts` is `null` (`None`) from servers that predate it. Listeners without arguments keep working.
- **New `interruptsOff` event** (`on_interrupts_off`, `InterruptsOffEvent`) with `{ reason }`, when the server turns barge-in off for the session (`"loop_breaker"`: repeated interrupts on the assistant's own voice). Before, that `config` message was dropped.

## 2026-12-03

### `attenlabs-saa` 0.9.2 · `@attenlabs/saa-js` 0.8.2

- **`@attenlabs/saa-js`: mic capture now sends exactly 16,000 samples a second.**
  - The capture worklet used to resample each 128-sample render quantum on its own and drop the remainder. At 48 kHz it sent 15,750 samples a second labelled as 16 kHz (about 15,850 at 44.1 kHz), with a gap in every quantum and no anti-alias filter.
  - It now runs a stateful resampler: a low-pass filter, then linear interpolation, with the filter history and read position carried across quanta.
- **`@attenlabs/saa-js`: `feedAudio()` keeps its resampling state between calls.** With a `sampleRate` other than 16 kHz it uses the same resampler, so chunk sizes no longer matter.
- **`@attenlabs/saa-js`: `audio.targetSampleRate` is deprecated.** It was documented as the rate audio is resampled to, but it never had an effect: audio always goes out at 16 kHz, the wire's rate. It still type-checks, and will be removed in a future major version.
- **`attenlabs-saa`: `feed_audio()` and the mic's fallback use the same resampler.**
  - With a `sample_rate` other than 16 kHz, `feed_audio()` used to resample each chunk on its own and drop the remainder, with no anti-alias filter. How short the audio came out depended on the chunk size: 1.6% at 48 kHz in 128-sample chunks, about 0.4% in 512-sample chunks, nothing in 480-sample chunks. The mic did the same when the device wouldn't open at 16 kHz and fell back to its native rate.
  - Both now keep the filter history and read position between chunks, so the rate is exact whatever the chunk sizes.
  - `feed_audio()` raises `ValueError` for a `sample_rate` that isn't positive.
- **Docs:** `@attenlabs/saa-js` and `attenlabs-saa`: the examples that push video frames now pass `serverProfile: "default"` (`server_profile="default"`). With `enableVideo: false` (`enable_video=False`) alone, the session gets the `audio_only` profile, which ignores pushed frames.

## 2026-11-02

### `attenlabs-saa` 0.9.1 · `@attenlabs/saa-js` 0.8.1

- A video stall no longer reconnects into the same failure. When the server reports that it got no video on a profile that needs it (an `error` with `code` `"video_stall"` or `"no_video"`, or a 1011 close with reason `"video stall"` from older servers), the client emits an `error` with kind `video`, titled "Video stalled" or "No video received". It then stops the camera, drops fed frames, and reconnects with the `audio_only` server profile, even over an explicit one. The next `start()` asks for video again.
- `attenlabs-saa`: a camera that will not open at `start()` now emits an `error` ("Camera unavailable", kind `environment`) besides the log warning, as `@attenlabs/saa-js` already did.

## 2026-09-28

### `attenlabs-saa` 0.9.0 · `@attenlabs/saa-js` 0.8.0

- Utterance handling, in preview. Opt in with `utterance_handling=True` (`utteranceHandling: true` in JS) and the server segments speech into utterances, transcribes each one, and scores whether it was aimed at the device or at a person. Each arrives as an `utterance_ended` event (`utteranceEnded`) with the text, the verdict, and the utterance audio; `utterance_config` (`utteranceConfig`) says whether the feature is on for the session. The stream is independent of `turn_ready`: drive your LLM from one or the other.
- The classifier is conditioned on the preceding dialogue, so feed back every assistant response, as spoken, with `add_assistant_turn()` (`addAssistantTurn()`). `set_utterance_threshold()` sets the one-sided decision threshold and `clear_utterance_history()` starts a new conversation (`setUtteranceThreshold()`, `clearUtteranceHistory()`).

### `saa-livekit-client` 0.4 · `saa-pipecat-client` 0.4

- Utterance handling, in preview, for the LiveKit and Pipecat-on-Daily clients. Opt in with `start_attention_session(..., utterance_handling=True)`. Each utterance arrives as an `UtteranceEndedEvent` through `@engine.on_utterance_ended`; `UtteranceConfigEvent` (`@engine.on_utterance_config`) says whether the feature is on for the session.
- New engine actions: `await engine.add_assistant_turn(text)`, `await engine.set_utterance_threshold(...)` and `await engine.clear_utterance_history()`, matching the streaming SDKs above.
- As in the streaming SDKs, the utterance stream is independent of `TurnReadyEvent`: drive your LLM from one or the other.

## 2026-08-13

### `attenlabs-saa` 0.8.0

- **Breaking (packaging):** `sounddevice` and `opencv-python` are no longer base dependencies. `pip install attenlabs-saa` now installs the wire only (`numpy`, `websocket-client`); the capture stack moves to the `[mic]`, `[camera]` and `[capture]` extras. Consumers that own their own audio (`enable_audio=False` + `feed_audio()`) install two wheels instead of four and no longer need libGL on headless Linux. Existing users who rely on the SDK opening their devices should install `attenlabs-saa[capture]`.
- `capture.py` no longer imports `cv2` at module load, so `import saa` works without OpenCV. Both capture imports now raise an `ImportError` naming the extra to install rather than a bare "No module named".

## 2026-07-15

### `attenlabs-saa` 0.7.2 · `@attenlabs/saa-js` 0.7.2

- better camera error handling, switch to audio_only profile
- websocket resource lifecycle improvements, better guards

## 2026-07-10

### `saa-pipecat-client` 0.3.4

- Fix leaking SessionHandle and improper close

## 2026-06-25

### `attenlabs-saa` 0.7.1

- Cleaner shutdown path and README updates. No API changes.

### `saa-livekit-client` 0.3.3 · `saa-pipecat-client` 0.3.3

- Error handling on startup: surface a clear error if the hosted agent fails to start.

### `saa-livekit-client` 0.3.2 · `saa-pipecat-client` 0.3.2

- Better environment-variable loading/handling; proper startup error if the agent fails; livekit-client stashing improvements plus a cap on the pending-turns dict.

## 2026-06-24

### `@attenlabs/saa-js` 0.7.0

- Network resilience: auto-reconnect with typed `reconnecting` / `reconnected` events, plus client-side logging helpers.

## 2026-06-23

### `attenlabs-saa` 0.7.0

- Network resilience: `auto_reconnect` (default on) with `on_reconnecting` / `on_reconnected` events and full-jitter backoff reconnect; network/broker helpers.

## 2026-06-19

### `@attenlabs/saa-js` 0.6.1 · `attenlabs-saa` 0.6.1

- Documentation and copy cleanup: clearer package descriptions, removed internal-tooling and integration jargon, and corrected the documented `jpegQuality` / `jpeg_quality` defaults (0.5 / 50). No API changes.

### `saa-livekit-client` 0.3.1 · `saa-pipecat-client` 0.3.1

- Documentation and copy cleanup: clearer package descriptions, removed internal-tooling and integration jargon, and dropped the cascaded sample in favor of the realtime and web samples. No API changes.

### `@attenlabs/saa-js` 0.6.0

- Native warmup signal: `warmupComplete` fires on the server's dedicated `warmup_complete` message, sent once the model is warmed up and producing real predictions (replacing the old heuristic of inferring readiness from the first non-zero-confidence prediction).
- Native AI-responding state: `PredictionEvent.responding` reflects the server's per-tick flag, with `source === "ai_responding"` as the old-server fallback. Consumers no longer need to synthesize a "responding" state during AI playback.
- External-frame capture: `feedAudio` / `feedVideo` accept caller-supplied media, and `serverProfile` (auto-selected `audio_only` when video is disabled) lets the SDK gate stacks that own their own capture loop.

### `attenlabs-saa` 0.6.0

- Parity with `@attenlabs/saa-js`: added the `interjection` event (`on_interjection` + `InterjectionEvent`) and `TurnReadyEvent.context` (e.g. `"interjection_follow_up"`), both previously missing.
- Native warmup signal: `on_warmup_complete` fires on the server's dedicated `warmup_complete` message (replacing the old first-non-zero-confidence heuristic), plus native AI-responding state (`PredictionEvent.responding`), matching the JS SDK.
- External-frame capture: `feed_audio` / `feed_video` accept caller-supplied media, and `server_profile` (auto-selected `audio_only` when `enable_video=False`) lets the SDK gate stacks that own their own capture loop.

### `saa-livekit-client` 0.3.0 · `saa-pipecat-client` 0.3.0

- `PredictionEvent.responding` surfaces the server's native AI-responding flag (falls back to `source == "ai_responding"`).
- `on_warmup` fires on the server's native `warmup_complete` message.
- Standardized on the `SAA_API_KEY` environment variable across docstrings and quickstarts.
- First public release of `saa-pipecat-client` (Pipecat-on-Daily hosted bridge).

### Examples

- Added `python/` and `web/` streaming-SDK demos (subtree-merged from the standalone demo repos): the SDK driving its own capture loop end to end, with detected turns routed to OpenAI Realtime.
- The `livekit/web` and `pipecat/web` browser samples now render the native warmup and AI-responding states (the prediction card shows a distinct "responding" colour during AI playback instead of "silent").

## Streaming SDKs, 0.3.x

Published 2026-05-14 (0.3.0, both SDKs), 2026-05-18 (`@attenlabs/saa-js` 0.3.1) and 2026-05-19 (`attenlabs-saa` 0.3.1).

### `@attenlabs/saa-js`

- WebSocket streaming client for the SAA cloud.
- Emits typed events: `prediction`, `vad`, `state`, `turnReady`, `config`, `stats`, `interrupt`, `interjection`, `error`, `disconnected`.
- Methods: `start`, `stop`, `mute`, `unmute`, `markResponding`, `setThreshold`, `on` / `off`.
- Audio captured at 16 kHz PCM16; video captured as JPEG (configurable fps).
- Audio-only mode: omit `videoElement` on `start`.

### `attenlabs-saa`

- Python equivalent of `@attenlabs/saa-js`.
- Same WebSocket protocol and operating thresholds.
- Decorator-based handlers: `@client.on_turn_ready`, `@client.on_prediction`, `@client.on_vad`, etc.
- Configurable mic and camera; `enable_video=False` for audio-only deployments.

## LiveKit hosted bridge, `saa-livekit-client` 0.1.0

- Summons a hidden participant into the customer's LiveKit room that runs the classifier server-side and publishes events on the `"saa"` data topic.
- `AttentionEngine` exposes `on_prediction` / `on_vad` / `on_turn_ready` / `on_interrupt` / `on_interjection` callbacks and `mute` / `unmute` / `responding_start` / `responding_stop` / `set_threshold` actions.
- `start_attention_session`, `attention_agent_token`, and `build_attention_entrypoint` helpers.
- No ML dependencies; pure Python.

## Examples

- `examples/livekit/`, two runnable LiveKit Agents 1.5.x samples: `voice_agent_realtime` and `web`.
