"""Music-only stem for Identify's last try (wizard-music#130, switch `club-identify`).

htdemucs splits a loud club clip into drums, bass, vocals and "other"; Shazam often still knows the song from the
"other" stem (synths, keys, pads) once the crowd and the PA's boom are gone. Torch and Demucs are about 1.5 GB, so they
are not in the image: a box that can afford them installs them once into its data folder the first time the switch is
on, and a box that can't (small memory or disk, or WIZARD_MUSIC_DEMUCS=off) skips this pass; the rest of Identify
works the same either way. WIZARD_MUSIC_DEMUCS=<python> uses a Demucs that is already installed elsewhere.
"""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import threading
import time
from pathlib import Path

# Known-good pins (CPU torch; Demucs 4.1 reads and writes audio itself, no torchaudio). PyPI's x86-64 torch is the CUDA
# build (GBs), so there the CPU build comes from the PyTorch index (`+cpu`); PyPI's arm64 torch is already CPU only.
TORCH_PIN = 'torch==2.15.0+cpu' if platform.machine().lower() in {'x86_64', 'amd64'} else 'torch==2.15.0'
DEMUCS_PIN = 'demucs==4.1.0'
NUMPY_PIN = 'numpy==2.4.6'   # Demucs imports numpy but doesn't declare it; the newest that installs on the image's Python 3.11
TORCH_INDEX = 'https://download.pytorch.org/whl/cpu'
MODEL = 'htdemucs'
MIN_MEMORY_GB = float(os.environ.get('WIZARD_MUSIC_DEMUCS_MIN_MEMORY_GB', '4'))
MIN_FREE_DISK_GB = float(os.environ.get('WIZARD_MUSIC_DEMUCS_MIN_DISK_GB', '3'))
SEPARATE_TIMEOUT = int(os.environ.get('WIZARD_MUSIC_DEMUCS_TIMEOUT', '240'))
INSTALL_TIMEOUT = int(os.environ.get('WIZARD_MUSIC_DEMUCS_INSTALL_TIMEOUT', '1800'))

_lock = threading.Lock()
_installing: threading.Thread | None = None
_last_error = ''
_failed_at = 0.0
RETRY_INSTALL_AFTER_S = 3600


def home(data_dir: Path) -> Path:
    return Path(data_dir) / 'demucs'


def _env(data_dir: Path) -> dict[str, str]:
    h = home(data_dir)
    env = dict(os.environ)
    # The model download and cache stay in Music's data folder, never in a shared home cache.
    (h / 'tmp').mkdir(parents=True, exist_ok=True)
    # pip unpacks torch (~800 MB) in TMPDIR: keep that on disk, not in the container's /tmp (RAM).
    env.update(HF_HOME=str(h / 'hf'), TORCH_HOME=str(h / 'torch'), XDG_CACHE_HOME=str(h / 'cache'), TMPDIR=str(h / 'tmp'),
               PIP_DISABLE_PIP_VERSION_CHECK='1')
    return env


def memory_gb() -> float:
    try:
        for line in Path('/proc/meminfo').read_text().splitlines():
            if line.startswith('MemTotal:'):
                return int(line.split()[1]) / 1024 / 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0.0


def free_disk_gb(data_dir: Path) -> float:
    try:
        return shutil.disk_usage(str(data_dir)).free / 1024 ** 3
    except OSError:
        return 0.0


def python(data_dir: Path) -> str | None:
    """The Python that runs Demucs here, or None while it is not installed."""
    setting = os.environ.get('WIZARD_MUSIC_DEMUCS', '').strip()
    if setting.lower() in {'off', '0', 'false', 'no'}:
        return None
    if setting and setting.lower() not in {'auto', 'on', '1', 'true', 'yes'}:
        return setting if Path(setting).exists() else None
    h = home(data_dir)
    py = h / 'venv/bin/python'
    return str(py) if (h / '.ready').exists() and py.exists() else None


def unavailable_reason(data_dir: Path) -> str | None:
    """Why this host skips the music-only pass, or None when it can run (or install) it."""
    setting = os.environ.get('WIZARD_MUSIC_DEMUCS', '').strip()
    if setting.lower() in {'off', '0', 'false', 'no'}:
        return 'Music-only pass is off on this host (WIZARD_MUSIC_DEMUCS=off)'
    if setting and setting.lower() not in {'auto', 'on', '1', 'true', 'yes'}:
        return None if Path(setting).exists() else f'Music-only pass: {setting} is missing'
    if python(data_dir):
        return None
    mem, disk = memory_gb(), free_disk_gb(data_dir)
    if mem < MIN_MEMORY_GB:
        return f'Music-only pass needs {MIN_MEMORY_GB:g} GB memory; this host has {mem:.1f} GB'
    if disk < MIN_FREE_DISK_GB and not (home(data_dir) / 'venv').exists():
        return f'Music-only pass needs {MIN_FREE_DISK_GB:g} GB free disk; this host has {disk:.1f} GB'
    return None


def _install(data_dir: Path) -> None:
    global _last_error, _failed_at
    h = home(data_dir)
    h.mkdir(parents=True, exist_ok=True)
    env = _env(data_dir)
    venv = h / 'venv'
    py = venv / 'bin/python'
    steps = [
        [os.environ.get('WIZARD_MUSIC_DEMUCS_BASE_PYTHON', 'python3'), '-m', 'venv', str(venv)],
        [str(py), '-m', 'pip', 'install', '--no-cache-dir', '-q', '--extra-index-url', TORCH_INDEX, TORCH_PIN],
        [str(py), '-m', 'pip', 'install', '--no-cache-dir', '-q', DEMUCS_PIN, NUMPY_PIN],
    ]
    log = h / 'install.log'
    try:
        with log.open('a') as out:
            out.write(f'--- install {time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}\n')
            for cmd in steps:
                if cmd[1:3] == ['-m', 'venv'] and py.exists():
                    continue
                out.flush()
                p = subprocess.run(cmd, stdout=out, stderr=subprocess.STDOUT, env=env, timeout=INSTALL_TIMEOUT)
                if p.returncode:
                    raise RuntimeError(f'{" ".join(cmd[:4])} failed (exit {p.returncode}); see {log}')
        # Fetch the model and prove the install on one second of silence before calling it ready.
        probe = h / 'probe'
        probe.mkdir(exist_ok=True)
        wav = probe / 'silence.wav'
        _silence(wav)
        _run_demucs(str(py), data_dir, wav, probe / 'out')
        shutil.rmtree(probe, ignore_errors=True)
        (h / '.ready').write_text(f'{TORCH_PIN} {DEMUCS_PIN} {NUMPY_PIN} {MODEL}\n')
        _last_error = ''
        _failed_at = 0.0
    except Exception as e:  # noqa: BLE001 - any failure leaves the pass off and says why
        _last_error = 'Music-only pass could not be installed: ' + str(e)[-400:]
        _failed_at = time.time()


def _silence(wav: Path) -> None:
    import wave
    with wave.open(str(wav), 'wb') as f:
        f.setparams((1, 2, 44100, 0, 'NONE', 'not compressed'))
        f.writeframes(b'\0\0' * 44100)


def ensure(data_dir: Path) -> None:
    """Start the one-time install in the background when this host can afford it and it isn't there yet."""
    global _installing
    if python(data_dir) or unavailable_reason(data_dir):
        return
    with _lock:
        if (_installing and _installing.is_alive()) or (_failed_at and time.time() - _failed_at < RETRY_INSTALL_AFTER_S):
            return
        _installing = threading.Thread(target=_install, args=(Path(data_dir),), name='music-demucs-install', daemon=True)
        _installing.start()


def wait_ready(data_dir: Path, timeout: float) -> str | None:
    """Python for Demucs, waiting up to `timeout` seconds for a running install to finish."""
    py = python(data_dir)
    if py:
        return py
    t = _installing
    if t and t.is_alive():
        t.join(timeout)
    return python(data_dir)


def last_error() -> str:
    return _last_error


def installing() -> bool:
    return bool(_installing and _installing.is_alive())


def _run_demucs(py: str, data_dir: Path, wav: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    cmd = [py, '-m', 'demucs', '-n', MODEL, '-o', str(out), '--filename', '{stem}.{ext}', str(wav)]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=_env(data_dir), timeout=SEPARATE_TIMEOUT)
    if p.returncode:
        raise RuntimeError((p.stderr or p.stdout or f'demucs exit {p.returncode}')[-600:])


def separate(data_dir: Path, wav: Path, out: Path, stem: str = 'other') -> Path:
    """Split `wav` with htdemucs and return the path of one stem (wav)."""
    py = python(data_dir)
    if not py:
        raise RuntimeError('Demucs is not installed')
    _run_demucs(py, data_dir, wav, out)
    p = out / MODEL / f'{stem}.wav'
    if not p.is_file():
        raise RuntimeError(f'Demucs wrote no {stem} stem')
    return p
