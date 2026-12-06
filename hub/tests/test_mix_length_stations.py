"""Auto-suggest matches length (wizard-music#147): no 30+ minute mix after a normal song, only mixes after a mix."""
import importlib
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest


@pytest.fixture
def hub(monkeypatch, tmp_path):
    monkeypatch.setenv('WIZARD_MUSIC_HUB_HOME', str(tmp_path))
    monkeypatch.setenv('WIZARD_MUSIC_LIBRARY', str(tmp_path / 'lib'))
    monkeypatch.delenv('WIZARD_MUSIC_ROUTER_URL', raising=False)
    monkeypatch.delenv('WIZARD_GRANTS_FILE', raising=False)
    root = str(Path(__file__).resolve().parents[1])
    sys.path.insert(0, root)
    sys.modules.pop('hub', None)
    module = importlib.import_module('hub')
    monkeypatch.setattr(module, 'queue_info', lambda *a, **k: None)
    monkeypatch.setattr(module, 'prefetch', lambda *a, **k: None)
    monkeypatch.setattr(module, 'related_artists', lambda artist: [])
    yield module
    for _ in range(100):  # let background curation finish before the database closes
        if not module._curating:
            break
        threading.Event().wait(0.05)
    module._db.close()
    sys.path.remove(root)


def add(hub, n, title, artist, minutes):
    tid = f'yt:{n:011d}'
    hub.db('INSERT INTO tracks VALUES(?,?,?,?,?,?,?,?,?)', (tid, title, artist, '', int(minutes * 60000), '', 'youtube', '', 0))
    return tid


def catalog(hub):
    """60 three-to-five minute songs by 20 artists and 12 mixes of 30 minutes to 90 minutes."""
    songs = [add(hub, i, f'Tune number {i}', f'Band {i % 20}', 3 + i % 3) for i in range(1, 61)]
    mixes = [add(hub, 100 + i, f'Deep set {i}', f'DJ {i}', 30 + i * 5) for i in range(12)]
    return songs, mixes


def serve(hub, started, upto=31):
    served = [t['id'] for t in started['tracks']]
    while len(served) < upto:
        more = hub.station_more(started['station']['id'], 10)
        if not more:
            break
        served += [t['id'] for t in more]
    return served


def test_a_constant_says_what_a_mix_is(hub):
    assert hub.MIX_MINUTES == 30
    assert hub.is_mix({'durationMs': 30 * 60000}) and not hub.is_mix({'durationMs': 30 * 60000 - 1000})
    assert not hub.is_mix({'durationMs': 0})  # length unknown: a song


def test_a_station_from_a_song_never_suggests_a_mix(hub, monkeypatch):
    songs, mixes = catalog(hub)
    radio = [x for i, song in enumerate(songs) for x in (mixes[i % 12], song)]  # every other candidate is a mix
    monkeypatch.setattr(hub, '_radio_from', lambda tid: list(radio))
    seed = songs[40]
    started = hub.create_station({'trackId': seed})
    served = serve(hub, started)
    assert served[0] == seed and len(started['tracks']) == 15  # the usual length, topped up with songs
    assert len(served[1:31]) == 30 and not set(served[1:31]) & set(mixes)


def test_a_station_from_a_mix_suggests_only_mixes(hub, monkeypatch):
    songs, mixes = catalog(hub)
    monkeypatch.setattr(hub, 'ONLINE', True)
    monkeypatch.setattr(hub, '_radio_from', lambda tid: songs[:30] + [mixes[5]])  # YouTube's radio: mostly songs
    asked = []

    class Source:
        def search(self, q, filter='songs', limit=20):
            asked.append((q, filter))
            items = [{'videoId': f'mixvid{i:05d}', 'title': f'{q} part {i}', 'artists': [{'name': 'Club'}],
                      'duration_seconds': 3600} for i in range(6)]
            return items + [{'videoId': 'shortvid001', 'title': 'a 4 minute song', 'artists': [{'name': 'X'}], 'duration_seconds': 240}]
    monkeypatch.setattr(hub, '_connector', Source())
    started = hub.create_station({'trackId': mixes[0]})
    served = serve(hub, started)
    assert served[0] == mixes[0]
    after = [hub.track(x) for x in served[1:]]
    assert after and all(hub.is_mix(t) for t in after)
    assert mixes[5] in served and 'yt:shortvid001' not in served
    assert {f for _, f in asked} == {'videos'} and any('Deep set 0' in q for q, _ in asked)


def test_a_mix_saved_under_playlists_and_long_library_tracks_are_mix_candidates(hub, monkeypatch):
    songs, mixes = catalog(hub)
    monkeypatch.setattr(hub, '_radio_from', lambda tid: list(songs))  # offline: the shuffled library
    saved = hub.save_playlist({'url': 'https://www.youtube.com/watch?v=abcdefghijk', 'title': 'Sunday set'})
    hub.db("INSERT INTO tracks VALUES('yt:abcdefghijk','Sunday set','Club','',5400000,'','youtube','',0)")
    hub.db("INSERT INTO tracks VALUES('lib:longlib','Long library mix','Me','',3600000,'','library','x',0)")
    assert saved['kind'] == 'video'
    started = hub.curated_station(hub.track(mixes[2]))  # what a tap or More like this starts
    ids = [t['id'] for t in started['tracks']]
    assert ids[0] == mixes[2] and {'yt:abcdefghijk', 'lib:longlib'} <= set(ids)
    assert all(hub.is_mix(hub.track(x)) for x in ids)


def test_the_seed_plays_as_asked_and_a_collection_keeps_its_own_songs(hub, monkeypatch):
    songs, mixes = catalog(hub)
    monkeypatch.setattr(hub, '_radio_from', lambda tid: [])
    sid = 'f' * 16
    state = {'seed': songs[0], 'queue': [mixes[1], mixes[2], songs[3]], 'played': [songs[0]], 'lastSeed': songs[0], 'pool': [mixes[1]]}
    hub.db('INSERT INTO stations VALUES(?,?,?,?,?)', (sid, 't', songs[0], json.dumps(state), 0))
    assert [t['id'] for t in hub._take(sid, state, 3, grow=False)] == [mixes[1], songs[3]]


def test_no_ai_connection_radio_fallback_follows_the_rule(hub, monkeypatch):
    songs, mixes = catalog(hub)
    monkeypatch.setattr(hub, '_radio_from', lambda tid: mixes + songs)
    started = hub.curated_station(hub.track(songs[10]))
    assert started['station']['picks'] == 'radio'
    served = serve(hub, started)
    assert served[0] == songs[10] and len(served[1:31]) == 30 and not set(served) & set(mixes)


class FakeRouter(BaseHTTPRequestHandler):
    reply: dict = {}
    seen: list = []

    def log_message(self, format, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        FakeRouter.seen.append(body)
        events = [{'type': 'delta', 'text': json.dumps(FakeRouter.reply)}, {'type': 'done'}]
        raw = ''.join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


@pytest.fixture
def router(monkeypatch, tmp_path):
    server = ThreadingHTTPServer(('127.0.0.1', 0), FakeRouter)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    grants = tmp_path / 'grants.json'
    grants.write_text(json.dumps({'outgoing': {'slot:connection-router': 'k' * 64},
                                  'provider_endpoints': {'slot:connection-router': f'http://127.0.0.1:{server.server_port}'}}))
    monkeypatch.setenv('WIZARD_GRANTS_FILE', str(grants))
    FakeRouter.seen = []
    yield FakeRouter
    server.shutdown()


def test_ai_picks_and_station_curate_never_list_a_mix_after_a_song(hub, router, monkeypatch):
    songs, mixes = catalog(hub)
    seed = songs[40]
    monkeypatch.setattr(hub, '_radio_from', lambda tid: [mixes[0], songs[30], mixes[1], songs[31]])
    titles = {'Deep set 4': mixes[4], 'Tune number 33': songs[32], 'Tune number 34': songs[33]}
    monkeypatch.setattr(hub, '_pick_search', lambda artist, title: [hub.track(titles[title])] if title in titles else [])
    router.reply = {'profile': 'p', 'songs': [{'ref': 'c0'}, {'artist': 'DJ 4', 'title': 'Deep set 4'},
                                              {'artist': 'Band 13', 'title': 'Tune number 33'},
                                              {'artist': 'Band 14', 'title': 'Tune number 34'}]}
    sid = hub.curated_station(hub.track(seed))['station']['id']
    view = hub.station_view(sid, wait=True, peek=10)  # what station_curate reads back
    assert view['tracks'] and not any(hub.is_mix(t) for t in view['tracks'])
    more = hub.station_more(sid, 10)
    assert more and not any(hub.is_mix(t) for t in more)
    prompt = router.seen[0]['messages'][0]['content']
    assert 'Deep set 0' not in prompt and 'Tune number 31' in prompt  # a mix is never offered to the AI after a song


def test_a_mix_station_does_not_ask_the_ai_for_songs(hub, router, monkeypatch):
    songs, mixes = catalog(hub)
    monkeypatch.setattr(hub, '_radio_from', lambda tid: songs[:5] + mixes[3:6])
    started = hub.curated_station(hub.track(mixes[0]))
    ids = [t['id'] for t in started['tracks']]
    assert ids[0] == mixes[0] and set(ids[1:]) == set(mixes[3:6]) and not router.seen
