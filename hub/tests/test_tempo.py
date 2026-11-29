"""tempo.py hears the beat of real audio (wizard-music#125): a four-on-the-floor kick with off-beat hats."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import tempo  # noqa: E402

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")


def beat(path: Path, bpm: float, secs: int = 35):
    """A kick on every beat and a noise hat between them, made by ffmpeg itself."""
    period = 60 / bpm
    kick = f"sin(2*PI*55*mod(t\\,{period}))*exp(-30*mod(t\\,{period}))"
    hat = f"(random(0)-0.5)*0.4*exp(-60*mod(t+{period / 2}\\,{period}))"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"aevalsrc={kick}+{hat}:s=22050:d={secs}", str(path)],
                   check=True)


@pytest.mark.parametrize("bpm", [118.0, 121.0, 124.0, 128.0])
def test_measures_the_beat_within_half_a_bpm(tmp_path, bpm):
    song = tmp_path / f"{bpm}.wav"
    beat(song, bpm)
    got = tempo.bpm_of(str(song))
    assert got is not None and abs(got - bpm) <= 0.5, got


def test_reads_bytes_and_a_later_start(tmp_path):
    song = tmp_path / "s.wav"
    beat(song, 122.0, 70)
    assert abs(tempo.bpm_of(data=song.read_bytes()) - 122.0) <= 0.5
    assert abs(tempo.bpm_of(str(song), start=30.0) - 122.0) <= 0.5


def test_no_clear_beat_is_none(tmp_path):
    hum = tmp_path / "hum.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "anoisesrc=d=30:c=pink:a=0.3", str(hum)], check=True)
    assert tempo.bpm_of(str(hum)) is None
    short = tmp_path / "short.wav"
    beat(short, 120.0, 5)
    assert tempo.bpm_of(str(short)) is None
