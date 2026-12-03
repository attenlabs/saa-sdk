from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional, Union

import numpy as np

TARGET_AUDIO_RATE = 16000
SEND_INTERVAL_SAMPLES = 1600  # 100 ms @ 16 kHz
VIDEO_INTERVAL_S = 0.25

MicDevice = Union[int, str, None]

_cv2_mod: Optional[Any] = None


def _cv2() -> Any:
    """OpenCV, imported on first use.

    Lazy for the same reason sounddevice is: `import saa` must work without
    the capture stack installed. Audio-only consumers (enable_video=False,
    feed_audio) never reach the camera path, and cv2 is a ~90 MB wheel that
    pulls libGL on headless Linux.
    """
    global _cv2_mod
    if _cv2_mod is None:
        try:
            import cv2
        except ImportError as exc:
            raise ImportError(
                "camera capture needs OpenCV, which is not installed. "
                "Install it with `pip install attenlabs-saa[camera]`, or pass "
                "enable_video=False and feed frames in with feed_video()."
            ) from exc
        _cv2_mod = cv2
    return _cv2_mod


@dataclass
class MicConfig:
    device: MicDevice = None
    channels: int = 1


@dataclass
class CameraConfig:
    device_index: int = 0
    width: int = 1920
    height: int = 1080
    jpeg_quality: int = 50


class MicCapture:
    """Sounddevice input stream → int16 PCM @ 16 kHz, chunked to 100 ms blocks."""

    def __init__(self, config: MicConfig, on_pcm16: Callable[[bytes], None]):
        self.config = config
        self.on_pcm16 = on_pcm16
        self._stream: Optional[Any] = None
        self._muted = False
        self._buffer = np.zeros(0, dtype=np.float32)
        self._src_rate = TARGET_AUDIO_RATE
        # Set when the stream runs at the device's native rate instead of 16 kHz.
        self._resampler: Optional[_StreamResampler] = None
        self._lock = threading.Lock()

    def start(self) -> None:
        # Imported lazily so `import saa` doesn't fail on systems without
        # PortAudio installed — users who only need video capture shouldn't
        # have to install the audio stack.
        try:
            import sounddevice as sd
        except ImportError as exc:
            raise ImportError(
                "mic capture needs sounddevice, which is not installed. "
                "Install it with `pip install attenlabs-saa[mic]`, or pass "
                "enable_audio=False and feed PCM in with feed_audio()."
            ) from exc

        device_info = sd.query_devices(
            self.config.device if self.config.device is not None else None,
            kind="input",
        )
        native_rate = int(device_info["default_samplerate"])

        # Prefer asking PortAudio for 16 kHz directly, so the host does the
        # resampling. Fall back to the device's native rate and our own
        # _StreamResampler if the host API refuses.
        try:
            self._stream = sd.InputStream(
                samplerate=TARGET_AUDIO_RATE,
                channels=self.config.channels,
                dtype="float32",
                device=self.config.device,
                callback=self._audio_callback,
            )
            self._src_rate = TARGET_AUDIO_RATE
            self._resampler = None
        except Exception:
            self._stream = sd.InputStream(
                samplerate=native_rate,
                channels=self.config.channels,
                dtype="float32",
                device=self.config.device,
                callback=self._audio_callback,
            )
            self._src_rate = native_rate
            self._resampler = (
                _StreamResampler(native_rate, TARGET_AUDIO_RATE)
                if native_rate != TARGET_AUDIO_RATE else None
            )
        self._stream.start()

    def _audio_callback(self, indata, frames, time_info, status):
        # Keep capturing even when muted. The server-side mic_muted flag
        # (set via the "mute" control action) only gates the LLM speech
        # accumulator; keep streaming audio every tick so the server's
        # attention inference stays live during AI playback.
        samples = indata[:, 0] if indata.ndim > 1 else indata.ravel()
        if self._resampler is not None:
            samples = self._resampler.process(samples)

        with self._lock:
            self._buffer = np.concatenate([self._buffer, samples])
            chunks: list[np.ndarray] = []
            while len(self._buffer) >= SEND_INTERVAL_SAMPLES:
                chunks.append(self._buffer[:SEND_INTERVAL_SAMPLES])
                self._buffer = self._buffer[SEND_INTERVAL_SAMPLES:]

        for chunk in chunks:
            pcm16 = np.clip(chunk * 32768.0, -32768, 32767).astype(np.int16)
            try:
                self.on_pcm16(pcm16.tobytes())
            except Exception:
                pass

    def mute(self) -> None:
        self._muted = True

    def unmute(self) -> None:
        with self._lock:
            self._buffer = np.zeros(0, dtype=np.float32)
        self._muted = False

    def stop(self) -> None:
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            except Exception:
                pass
            self._stream = None


class CameraCapture:
    """OpenCV webcam → JPEG bytes at a fixed 250 ms interval.

    A reader thread continuously drains the camera so the encoder always
    snapshots the freshest available frame; without this, AVFoundation /
    V4L2 / MSMF can hand back frames buffered up to ~150 ms ago.
    """

    def __init__(self, config: CameraConfig, on_jpeg: Callable[[bytes], None]):
        self.config = config
        self.on_jpeg = on_jpeg
        self._cap: Optional[Any] = None  # cv2.VideoCapture
        self._reader_thread: Optional[threading.Thread] = None
        self._sender_thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._latest_frame: Optional[np.ndarray] = None
        self._frame_lock = threading.Lock()

    def start(self) -> None:
        cv2 = _cv2()
        self._cap = cv2.VideoCapture(self.config.device_index)
        if self._cap.isOpened():
            self._cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.config.width)
            self._cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.config.height)
            self._cap.set(cv2.CAP_PROP_FPS, 30)
            # Best-effort on backends that honour it (V4L2, MSMF). AVFoundation
            # ignores it, but the reader thread keeps the queue drained anyway.
            self._cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        self._stop.clear()
        self._latest_frame = None
        self._reader_thread = threading.Thread(
            target=self._reader, daemon=True, name="saa-camera-read")
        self._sender_thread = threading.Thread(
            target=self._sender, daemon=True, name="saa-camera-send")
        self._reader_thread.start()
        self._sender_thread.start()

    def is_open(self) -> bool:
        """True when the underlying device actually opened. cv2.VideoCapture
        never raises on a missing/busy device, so isOpened() is the only signal
        that the camera is live and will hand back frames."""
        return self._cap is not None and self._cap.isOpened()

    def _reader(self) -> None:
        while not self._stop.is_set():
            if self._cap is None or not self._cap.isOpened():
                time.sleep(0.01)
                continue
            ok, frame = self._cap.read()
            if not ok or frame is None:
                time.sleep(0.005)
                continue
            with self._frame_lock:
                self._latest_frame = frame

    def _sender(self) -> None:
        cv2 = _cv2()
        jpeg_params = [int(cv2.IMWRITE_JPEG_QUALITY), int(self.config.jpeg_quality)]
        next_deadline = time.monotonic()
        while not self._stop.is_set():
            now = time.monotonic()
            if now < next_deadline:
                time.sleep(min(0.05, next_deadline - now))
                continue
            next_deadline = now + VIDEO_INTERVAL_S

            with self._frame_lock:
                frame = self._latest_frame
            if frame is None:
                continue
            ok, buf = cv2.imencode(".jpg", frame, jpeg_params)
            if not ok:
                continue
            try:
                self.on_jpeg(buf.tobytes())
            except Exception:
                pass

    def stop(self) -> None:
        self._stop.set()
        for t in (self._reader_thread, self._sender_thread):
            if t is not None:
                t.join(timeout=2.0)
        self._reader_thread = None
        self._sender_thread = None
        if self._cap is not None:
            try:
                self._cap.release()
            except Exception:
                pass
            self._cap = None


def _low_pass_taps(from_rate: float, to_rate: float) -> np.ndarray:
    """Low-pass taps for downsampling ``from_rate`` to ``to_rate``: a
    Blackman-windowed sinc with its -6 dB point at 0.45 × to_rate and its
    stopband starting at the output Nyquist (to_rate / 2), so nothing above it
    folds back into the band."""
    cutoff = 0.45 * to_rate
    transition = 0.1 * to_rate  # Blackman: transition ≈ 5.5 × from_rate / taps
    n = int(np.ceil(5.5 * from_rate / transition))
    if n % 2 == 0:
        n += 1
    fc = cutoff / from_rate
    x = np.arange(n) - (n - 1) / 2
    taps = 2 * fc * np.sinc(2 * fc * x) * np.blackman(n)
    return taps / taps.sum()


class _StreamResampler:
    """Resamples mono float32 audio that arrives in chunks of any size: a
    low-pass filter when downsampling, then linear interpolation. The filter
    history and the read position carry over from one chunk to the next, so
    the output rate is exact and chunk boundaries leave no gaps. Same algorithm
    as saa-js's StreamResampler (capture.ts and audio-processor.js); keep them
    in step."""

    def __init__(self, from_rate: float, to_rate: float):
        if not (from_rate > 0 and to_rate > 0):
            raise ValueError(f"sample rates must be positive, got {from_rate} -> {to_rate}")
        self.from_rate = from_rate
        self.to_rate = to_rate
        self._step = from_rate / to_rate
        self._taps = _low_pass_taps(from_rate, to_rate) if from_rate > to_rate else None
        self._history = np.zeros(0 if self._taps is None else len(self._taps) - 1, dtype=np.float32)
        self._carry = np.zeros(0, dtype=np.float32)
        self._pos = 0.0

    def process(self, x: np.ndarray) -> np.ndarray:
        if self._step == 1 or len(x) == 0:
            return x
        x = np.asarray(x, dtype=np.float32)
        if self._taps is not None:
            ext = np.concatenate([self._history, x])
            self._history = ext[len(x):].copy()
            x = np.convolve(ext, self._taps, mode="valid").astype(np.float32)

        buf = np.concatenate([self._carry, x])
        # Read positions pos, pos + step, ... while there is a sample after each.
        count = max(0, int(np.ceil((len(buf) - 1 - self._pos) / self._step)))
        pos = self._pos + self._step * np.arange(count)
        pos = pos[pos + 1 < len(buf)]  # float rounding can overshoot by one
        i = pos.astype(np.int64)
        out = buf[i] + (buf[i + 1] - buf[i]) * (pos - i).astype(np.float32)

        next_pos = self._pos + self._step * len(pos)
        keep_from = min(int(next_pos), len(buf))
        self._carry = buf[keep_from:].copy()
        self._pos = next_pos - keep_from
        return out
