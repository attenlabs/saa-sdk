"""Resampling to the wire's 16 kHz, for feed_audio() and the mic's native-rate fallback.

Both used to resample each chunk on its own and drop the remainder: at 48 kHz in
128-sample chunks they sent 157,500 samples per 10 s labelled as 160,000, with a gap
at every chunk and no anti-alias filter. These tests pin the fix: exact rate whatever
the chunk sizes, no gaps, and content above 8 kHz filtered out instead of folding back.
Mirrors saa-js's test/resample.test.mjs.
"""
from __future__ import annotations

import numpy as np
import pytest

from saa import AttentionClient
from saa.capture import MicCapture, MicConfig, _StreamResampler


def _sine(freq, rate, n, amp=0.5):
    return (amp * np.sin(2 * np.pi * freq * np.arange(n) / rate)).astype(np.float32)


def _in_chunks(resampler, x, size):
    return np.concatenate([resampler.process(x[i:i + size]) for i in range(0, len(x), size)])


def _rms(x, start=0):
    return float(np.sqrt(np.mean(x[start:].astype(np.float64) ** 2)))


# ---- _StreamResampler ----------------------------------------------------------

@pytest.mark.parametrize("rate,size", [
    (48000, 128), (48000, 441), (44100, 128), (44100, 1000), (96000, 128), (8000, 160),
])
def test_the_output_rate_is_exact_whatever_the_chunk_sizes(rate, size):
    out = _in_chunks(_StreamResampler(rate, 16000), np.zeros(rate * 10, dtype=np.float32), size)
    assert abs(len(out) - 160000) <= 2, f"{rate} Hz in {size}-sample chunks gave {len(out)} samples for 10 s"


@pytest.mark.parametrize("rate", [48000, 44100])
def test_a_tone_comes_through_intact_with_no_gaps_at_chunk_boundaries(rate):
    resampler = _StreamResampler(rate, 16000)
    out = _in_chunks(resampler, _sine(440, rate, rate * 2), 128)
    step = rate / 16000
    delay = (len(resampler._taps) - 1) / 2  # linear-phase filter delay, input samples
    j = np.arange(200, len(out))
    ideal = 0.5 * np.sin(2 * np.pi * 440 * (j * step - delay) / rate)
    worst = float(np.max(np.abs(out[200:] - ideal)))
    assert worst < 0.003, f"{rate} Hz: worst error {worst}"


@pytest.mark.parametrize("rate,freq", [(48000, 12000), (48000, 9000), (44100, 10000)])
def test_content_above_the_output_nyquist_is_filtered_out_instead_of_folding_back(rate, freq):
    out = _in_chunks(_StreamResampler(rate, 16000), _sine(freq, rate, rate), 128)
    assert _rms(out, 200) < 0.005, f"{freq} Hz at {rate} Hz left rms {_rms(out, 200)}"


@pytest.mark.parametrize("rate", [48000, 44100, 8000])
def test_chunk_sizes_do_not_change_the_output(rate):
    x = _sine(440, rate, rate)
    whole = _StreamResampler(rate, 16000).process(x)
    for size in (1, 128, 1000):
        chunked = _in_chunks(_StreamResampler(rate, 16000), x, size)
        assert len(chunked) == len(whole)
        np.testing.assert_allclose(chunked, whole, atol=1e-5)


def test_16_khz_passes_through_untouched():
    x = _sine(440, 16000, 1600)
    assert _StreamResampler(16000, 16000).process(x) is x


@pytest.mark.parametrize("rate", [0, -48000])
def test_a_rate_that_is_not_positive_raises(rate):
    with pytest.raises(ValueError):
        _StreamResampler(rate, 16000)


# ---- feed_audio end to end -------------------------------------------------------

class _FakeWs:
    def __init__(self):
        self.audio: list[bytes] = []

    def send(self, data, opcode=None):
        if isinstance(data, (bytes, bytearray)):
            self.audio.append(bytes(data))


def _feeding_client():
    c = AttentionClient(url="ws://x/ws", enable_audio=False, enable_video=False)
    ws = _FakeWs()
    c._ws = ws
    c._ws_open.set()
    c._started = True  # start() without the network
    return c, ws


def test_feed_audio_at_48_khz_in_128_sample_chunks_sends_16_khz_exactly():
    c, ws = _feeding_client()
    x = _sine(440, 48000, 48000 * 10)
    for i in range(0, len(x), 128):
        c.feed_audio(x[i:i + 128], sample_rate=48000)
    # 10 s is 100 frames of 1,600 samples. The old per-chunk resampling sent 98.
    assert 99 <= len(ws.audio) <= 100, f"{len(ws.audio)} frames"


def test_feed_audio_keeps_one_resampler_per_rate_and_stop_resets_it():
    c, _ = _feeding_client()
    c.feed_audio(_sine(440, 48000, 480), sample_rate=48000)
    first = c._feed_resampler
    c.feed_audio(_sine(440, 48000, 480), sample_rate=48000)
    assert c._feed_resampler is first
    c.feed_audio(_sine(440, 44100, 441), sample_rate=44100)
    assert c._feed_resampler is not first and c._feed_resampler.from_rate == 44100
    c.feed_audio(_sine(440, 16000, 160))  # 16 kHz bypasses the resampler
    assert c._feed_resampler.from_rate == 44100
    c.stop()
    assert c._feed_resampler is None


# ---- the mic's native-rate fallback ----------------------------------------------

def test_the_mic_callback_at_48_khz_sends_16_khz_exactly():
    frames: list[bytes] = []
    mic = MicCapture(MicConfig(), on_pcm16=frames.append)
    mic._src_rate = 48000
    mic._resampler = _StreamResampler(48000, 16000)  # what start() sets when PortAudio refuses 16 kHz
    x = _sine(440, 48000, 48000 * 10)
    for i in range(0, len(x), 128):
        block = x[i:i + 128].reshape(-1, 1)  # sounddevice hands (frames, channels)
        mic._audio_callback(block, len(block), None, None)
    assert 99 <= len(frames) <= 100, f"{len(frames)} frames"
    assert all(len(f) == 1600 * 2 for f in frames)
