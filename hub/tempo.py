"""Tempo of a song from its audio (wizard-music#125): beats per minute, or None when the beat is not clear.

A station that should sound like one steady mix (deep house at 118-124 BPM) needs each song's tempo, and nothing
the catalogs give is reliable (Deezer's bpm is 0 for most songs). So the hub listens: ffmpeg decodes 30 seconds
into two curves, the hi-hats (above 5 kHz) and the kick (below 180 Hz); the rise in loudness every 6 ms is
the onset curve, and the lag at which that curve best repeats itself (one beat, two beats and a bar together) is
the beat. Pure Python on purpose: the hub image ships no numpy. About a quarter of a second for 30 seconds of audio.
"""
from __future__ import annotations

import array
import math
import operator
import subprocess
import sys

SR, HOP = 11025, 64
FPS = SR / HOP
LOW_BPM, HIGH_BPM = 80.0, 180.0
SECONDS = 30.0
MIN_SECONDS = 10.0
CLEAR = 0.35        # weakest periodicity that still counts as a beat
CLEAR_MARGIN = 1.15  # and how far it must stand above any other tempo


def _envelope(pcm) -> list[float]:
    n = len(pcm) // HOP
    loud = []
    for i in range(n):
        seg = pcm[i * HOP:(i + 1) * HOP]
        loud.append(math.log1p(math.sqrt(sum(map(operator.mul, seg, seg)) / HOP)))
    onset = [max(0.0, loud[i] - loud[i - 1]) for i in range(1, n)]
    mean = sum(onset) / max(1, len(onset))
    return [v - mean for v in onset]


def _autocorrelation(env: list[float], max_lag: int) -> list[float]:
    out = []
    for lag in range(max_lag + 2):
        n = len(env) - lag
        out.append(sum(map(operator.mul, env, env[lag:])) / n if n > 0 else 0.0)
    return out


def _at(ac: list[float], lag: float) -> float:
    i = int(lag)
    if i + 1 >= len(ac):
        return 0.0
    f = lag - i
    return ac[i] * (1 - f) + ac[i + 1] * f


def _decode(src: str, start: float, data: bytes | None, ffmpeg: str) -> tuple:
    """30 s of audio as two mono 11 kHz curves in one ffmpeg run: the hi-hats (above 5 kHz) and the kick (below 180 Hz)."""
    mono = "aformat=sample_fmts=s16:channel_layouts=mono"
    graph = (f"[0:a]aformat=channel_layouts=mono,aresample={SR},asplit=2[a][b];"
             f"[a]highpass=f=5000,{mono}[h];[b]lowpass=f=180,{mono}[l];"
             "[h][l]amerge=inputs=2,aformat=sample_fmts=s16:channel_layouts=stereo[out]")
    cmd = [ffmpeg, "-v", "error", "-nostdin"] + (["-ss", f"{start:.1f}"] if start else [])
    cmd += ["-i", "pipe:0" if data is not None else src, "-t", str(SECONDS), "-vn", "-filter_complex", graph,
            "-map", "[out]", "-f", "s16le", "-"]
    raw = subprocess.run(cmd, input=data, capture_output=True, timeout=60).stdout
    pcm = array.array("h")
    pcm.frombytes(raw[: len(raw) // 4 * 4])
    if sys.byteorder == "big":
        pcm.byteswap()
    return pcm[0::2], pcm[1::2]


def bpm_of(src: str = "", start: float = 0.0, data: bytes | None = None, ffmpeg: str = "ffmpeg") -> float | None:
    """The tempo of 30 s of audio from a file (src, from `start` seconds) or from bytes (data), or None."""
    max_lag = int(4 * FPS * 60 / LOW_BPM) + 1
    curves = []
    for pcm in _decode(src, start, data, ffmpeg):
        env = _envelope(pcm)
        if len(env) < FPS * MIN_SECONDS:
            return None
        ac = _autocorrelation(env, max_lag)
        if ac[0] <= 0:
            return None
        curves.append(ac)

    def score(bpm: float) -> float:
        lag = FPS * 60 / bpm
        prior = math.exp(-0.5 * (math.log2(bpm / 120) / 0.6) ** 2)  # dance music sits near 120: halves and doubles lose
        return prior * sum((_at(ac, lag) + _at(ac, 2 * lag) + _at(ac, 4 * lag)) / ac[0] for ac in curves)

    coarse = sorted(((score(b / 2), b / 2) for b in range(int(LOW_BPM * 2), int(HIGH_BPM * 2) + 1)), reverse=True)
    top, bpm = coarse[0]
    rival = next((s for s, b in coarse[1:] if abs(b - bpm) > 3), 0.0)
    if top < CLEAR or top < CLEAR_MARGIN * rival:
        return None  # no clear beat: a breakdown, an ambient intro, a ballad
    best = max((score(bpm + d / 20), bpm + d / 20) for d in range(-10, 11))
    return round(best[1], 1)


if __name__ == "__main__":
    for path in sys.argv[1:]:
        print(path, bpm_of(path))
