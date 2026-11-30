"""Identify in loud rooms (wizard-music#130, switch club-identify): windows, consensus, retries, music-only fallback."""
import importlib
import io
import json
import struct
import sys
import uuid
import wave
from pathlib import Path
import random

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture
def identify(tmp_path, monkeypatch):
    monkeypatch.setenv('WIZARD_MUSIC_HUB_HOME', str(tmp_path))
    monkeypatch.setenv('WIZARD_SWITCHES_DIR', str(tmp_path))
    import identify as module
    module = importlib.reload(module)
    module.init_db()
    monkeypatch.setattr(module, 'enqueue', lambda cid: True)
    monkeypatch.setattr(module, 'enrich', lambda title, artist: {'title': title, 'artist': artist})
    sleeps = []
    monkeypatch.setattr(module, '_pause', lambda s: sleeps.append(s))
    module._sleeps = sleeps
    return module


def club(tmp_path, on=True):
    (tmp_path / 'switches.json').write_text(json.dumps({'club-identify': on}))


def clip(identify, seconds):
    b = io.BytesIO(); rng = random.Random(7)
    with wave.open(b, 'wb') as f:
        f.setparams((1, 2, 44100, 0, 'NONE', 'not compressed'))
        f.writeframes(struct.pack('<' + 'h' * int(44100 * seconds), *[rng.randint(-3000, 3000) for _ in range(int(44100 * seconds))]))
    cid = str(uuid.uuid4())
    identify.accept(cid, b.getvalue(), 'audio/wav', {})
    return cid


def song(title, offset, artist='Artist'):
    return {'ok': True, 'raw': {'track': {'title': title, 'subtitle': artist, 'share': {}, 'images': {}}, 'matches': [{'offset': offset, 'timeskew': 0, 'frequencyskew': 0}]}}


# Shazam's real no-match answer carries retryms 12000 (a 'keep listening' hint, not a rate limit).
NONE = {'ok': True, 'raw': {'matches': [], 'tagid': 'x', 'retryms': 12000}}


def test_windows_cover_the_whole_clip(identify):
    assert identify.windows(13) == [(0.0, 10.0), (2.0, 12.0), (3.0, 13.0)]
    assert identify.windows(6.5) == [(0.0, 6.5)]
    w = identify.windows(30)
    assert w[0] == (0.0, 10.0) and w[-1] == (20.0, 30.0) and len(w) == 11
    assert all(b - a == 10 for a, b in identify.windows(23.3))
    assert identify.windows(23.3)[-1][1] == 23.3


def test_switch_off_keeps_the_old_pipeline(identify, tmp_path, monkeypatch):
    club(tmp_path, False)
    calls = []
    monkeypatch.setattr(identify, 'shazam_lookup', lambda path, **kw: calls.append(kw) or NONE)
    cid = clip(identify, 13)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    pre = {a['preprocess'] for a in cap['attempts'] if a['provider'] == 'shazamio'}
    assert pre == {'normalized-window', 'filtered-window'}
    assert len(calls) == 2 and calls == [{}, {}]   # one 16 s start, two passes, shazamio's own retries
    assert not any(a['provider'] == 'demucs' for a in cap['attempts'])


def test_consensus_ranks_by_windows_and_agreeing_position(identify, tmp_path, monkeypatch):
    club(tmp_path)
    # A 13 s clip: windows at 0, 2 and 3 s. The real song places the clip at 54 s in all three; a lookalike once.
    answers = {0: song('Real', 54.0), 2000: song('Real', 56.1), 3000: song('Lookalike', 10.0, 'Other')}
    seen = []

    def lookup(path, **kw):
        seen.append(Path(path).name); assert kw == {'one_try': True}
        start = int(Path(path).stem.split('_')[-1])
        return answers[start]
    monkeypatch.setattr(identify, 'shazam_lookup', lookup)
    cid = clip(identify, 13)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    assert cap['status'] == 'has_leads'
    assert [c['title'] for c in cap['candidates']] == ['Real', 'Lookalike']
    real = cap['candidates'][0]
    assert real['confidence'] == 4   # 2 windows + 2 agreeing positions
    assert real['raw_json']['consensus'] == {'windows': 2, 'agree': 2, 'score': 4, 'of': 3, 'preprocess': 'normalized-window'}
    assert cap['candidates'][1]['confidence'] == 1
    matches = [a for a in cap['attempts'] if a['outcome'] == 'match']
    assert sorted((a['segment_start_s'], a['segment_end_s'], a['preprocess'], a['confidence']) for a in matches) == [
        (0.0, 10.0, 'filtered-window', 4), (0.0, 10.0, 'normalized-window', 4), (2.0, 12.0, 'filtered-window', 4),
        (2.0, 12.0, 'normalized-window', 4), (3.0, 13.0, 'filtered-window', 1), (3.0, 13.0, 'normalized-window', 1)]
    assert len(seen) == 6   # 3 windows x (normalized, filtered)
    assert identify._sleeps == []   # no fixed pause between windows
    # Demucs never ran: the normal pass found a song.
    assert not any(a['provider'] == 'demucs' for a in cap['attempts'])
    assert identify.list_captures()[0]['best_title'] == 'Real'


def test_retries_failed_decode_429_and_retryms(identify, tmp_path, monkeypatch):
    club(tmp_path)
    queue = [
        {'ok': False, 'error': 'Traceback ...\nshazamio.exceptions.FailedDecodeJson: Failed to decode json'},
        {'ok': True, 'raw': {'retryms': 7000}},   # a throttle body: no matches list
        {'ok': False, 'error': 'aiohttp.ClientResponseError: 429, message=Too Many Requests'},
        song('Real', 30.0),
    ]
    monkeypatch.setattr(identify, 'shazam_lookup', lambda path, **kw: queue.pop(0) if queue else NONE)
    cid = clip(identify, 8)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    assert cap['status'] == 'has_leads' and cap['candidates'][0]['title'] == 'Real'
    assert identify._sleeps == [1.5, 7.0, 6.0]   # back-off, retryms honoured, back-off
    m = [a for a in cap['attempts'] if a['outcome'] == 'match'][0]
    assert m['raw_response_json']['consensus']['windows'] == 1
    # A plain no-match and other errors are final.
    queue[:] = [NONE]
    identify._sleeps.clear()
    assert identify.shazam_retrying(Path('x.wav'))['retries'] == 0 and identify._sleeps == []
    queue[:] = [{'ok': False, 'error': 'ffmpeg could not read'}]
    identify._sleeps.clear()
    assert identify.shazam_retrying(Path('x.wav'))['retries'] == 0 and identify._sleeps == []


def test_music_only_fallback_runs_only_after_nothing_and_needs_two_agreeing_windows(identify, tmp_path, monkeypatch):
    club(tmp_path)
    import separate
    asked = []

    def fake_separate(data_dir, wav, out, stem='other'):
        assert stem == 'other' and Path(wav).name == 'normalized.wav'
        out.mkdir(parents=True, exist_ok=True)
        p = out / 'other.wav'; p.write_bytes(Path(wav).read_bytes()); asked.append(p)
        return p
    monkeypatch.setattr(separate, 'python', lambda d: '/usr/bin/python3')
    monkeypatch.setattr(separate, 'separate', fake_separate)
    monkeypatch.setattr(separate, 'unavailable_reason', lambda d: None)

    def lookup(path, **kw):
        name = Path(path).name
        if name.startswith(('normalized-window', 'filtered-window')): return NONE
        start = int(Path(path).stem.split('_')[-1])
        return {0: song('Stem song', 80.0), 2000: song('Stem song', 82.2), 3000: song('Single stem guess', 5.0, 'X')}[start]
    monkeypatch.setattr(identify, 'shazam_lookup', lookup)
    cid = clip(identify, 13)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    assert len(asked) == 1
    assert [c['title'] for c in cap['candidates']] == ['Stem song']   # the lone stem guess is not a candidate
    assert cap['candidates'][0]['raw_json']['consensus']['preprocess'] == 'demucs-other'
    pre = [a['preprocess'] for a in cap['attempts'] if a['provider'] == 'shazamio']
    assert set(pre[:6]) == {'normalized-window', 'filtered-window'} and pre[6:] and set(pre[6:]) == {'demucs-other'}
    assert any(a['provider'] == 'demucs' and a['outcome'] == 'ok' for a in cap['attempts'])
    assert not (Path(cap['raw_path']).parent / 'demucs').exists()   # stems are not kept, the clip is
    assert Path(cap['raw_path']).is_file()


def test_no_demucs_host_records_why_and_keeps_audio(identify, tmp_path, monkeypatch):
    club(tmp_path)
    monkeypatch.setenv('WIZARD_MUSIC_DEMUCS', 'off')
    monkeypatch.setattr(identify, 'shazam_lookup', lambda path, **kw: NONE)
    cid = clip(identify, 13)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    assert cap['status'] == 'no_match'
    d = [a for a in cap['attempts'] if a['provider'] == 'demucs']
    assert d and d[0]['outcome'] == 'not_configured' and 'off' in d[0]['error'] and d[0]['preprocess'] == 'demucs-other'
    assert Path(cap['raw_path']).is_file() and Path(cap['normalized_path']).is_file()


def test_small_host_skips_install(tmp_path, monkeypatch):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import separate
    separate = importlib.reload(separate)
    monkeypatch.delenv('WIZARD_MUSIC_DEMUCS', raising=False)
    monkeypatch.setattr(separate, 'memory_gb', lambda: 2.0)
    assert 'memory' in separate.unavailable_reason(tmp_path)
    started = []
    monkeypatch.setattr(separate.threading, 'Thread', lambda **kw: started.append(kw))
    separate.ensure(tmp_path)
    assert started == []
    monkeypatch.setattr(separate, 'memory_gb', lambda: 16.0)
    monkeypatch.setattr(separate, 'free_disk_gb', lambda d: 1.0)
    assert 'disk' in separate.unavailable_reason(tmp_path)
    monkeypatch.setattr(separate, 'free_disk_gb', lambda d: 50.0)
    assert separate.unavailable_reason(tmp_path) is None
    assert separate.python(tmp_path) is None   # not installed until the install proved itself (.ready)


def test_short_clip_skips_the_separation(identify, tmp_path, monkeypatch):
    club(tmp_path)
    import separate
    monkeypatch.setattr(separate, 'separate', lambda *a, **k: pytest.fail('a one-window clip never needs Demucs'))
    monkeypatch.setattr(identify, 'shazam_lookup', lambda path, **kw: NONE)
    cid = clip(identify, 7)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    assert cap['status'] == 'no_match' and cap['duration_s'] < identify.SHORT_CLIP_S
    assert [a['outcome'] for a in cap['attempts'] if a['provider'] == 'demucs'] == ['skipped']


def test_windows_agree_through_any_of_shazams_matches(identify):
    # Real answers (Levels on the music-only stem): the first match differs per window, a later one agrees.
    def hit(start, offsets):
        raw = {'track': {'title': 'Levels', 'subtitle': 'Avicii'}, 'matches': [{'offset': o} for o in offsets]}
        return {'start': start, 'title': 'Levels', 'artist': 'Avicii', 'positions': identify._positions(raw, start)}
    sc = identify.consensus([hit(2.0, [86.5, 122.6, 140.1]), hit(3.25, [57.35, 87.75, 141.35])])
    assert {k: v for k, v in sc[('Levels', 'Avicii')].items() if k != 'skew'} == {'windows': 2, 'agree': 2, 'score': 4, 'hits': 2}
    far = identify.consensus([hit(2.0, [86.5]), hit(3.25, [20.0])])
    assert far[('Levels', 'Avicii')]['agree'] == 0


def test_equal_scores_prefer_the_recording_heard_at_its_own_speed(identify, tmp_path, monkeypatch):
    # Real answers: one window, normalized pass named a DJ mix (timeskew -0.022), filtered pass named the song (0.0008).
    club(tmp_path)

    def lookup(path, **kw):
        name = Path(path).name
        if not name.endswith('_3000.wav'): return NONE
        if name.startswith('normalized'):
            return {'ok': True, 'raw': {'track': {'title': 'This Is Me', 'subtitle': 'DJ Delta One'}, 'matches': [{'offset': 669.4, 'timeskew': -0.02204, 'frequencyskew': 0.00011}]}}
        return {'ok': True, 'raw': {'track': {'title': 'San Frandisco', 'subtitle': 'Dom Dolla'}, 'matches': [{'offset': 59.4, 'timeskew': 0.00079, 'frequencyskew': -0.00064}]}}
    monkeypatch.setattr(identify, 'shazam_lookup', lookup)
    cid = clip(identify, 13)
    identify.recognize(cid)
    cap = identify.get_capture(cid)
    assert [c['title'] for c in cap['candidates']] == ['San Frandisco', 'This Is Me']
    assert identify.list_captures()[0]['best_title'] == 'San Frandisco'
