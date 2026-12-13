"""What style is this? (wizard-music#152): the tag merge, the per-song cache and every failure state (router mocked)."""
import importlib
import json
import sys
import threading
import time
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
    monkeypatch.setattr(module, 'ONLINE', False)  # no MusicBrainz / Apple calls from tests
    yield module
    module._db.close()
    sys.path.remove(root)


def add(hub, vid, title, artist, genre=None, album=''):
    tid = f'yt:{vid}'
    hub.db('INSERT INTO tracks VALUES(?,?,?,?,?,?,?,?,?)', (tid, title, artist, album, 300000, '', 'youtube', '', 0))
    if genre is not None:
        hub.db('INSERT INTO track_info(id,genre,similar,at) VALUES(?,?,?,?)', (tid, genre, None, 0))
    return tid


def artist_tags(hub, name, tags, source='musicbrainz'):
    hub.db('INSERT OR REPLACE INTO artist_styles(key,name,tags,source,at) VALUES(?,?,?,?,?)',
           (hub._key(name), name, json.dumps(tags), source, 0))


class FakeRouter(BaseHTTPRequestHandler):
    reply = {}
    seen = []
    delay = 0.0
    error = ''

    def log_message(self, format, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        FakeRouter.seen.append((self.path, dict(self.headers), body))
        if FakeRouter.delay:
            time.sleep(FakeRouter.delay)
        if FakeRouter.error:
            events = [{'type': 'error', 'code': FakeRouter.error}]
        else:
            text = json.dumps(FakeRouter.reply)
            events = [{'type': 'delta', 'text': text[:15]}, {'type': 'delta', 'text': text[15:]}, {'type': 'done'}]
        raw = ''.join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except OSError:
            pass


@pytest.fixture
def router(monkeypatch, tmp_path):
    server = ThreadingHTTPServer(('127.0.0.1', 0), FakeRouter)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    grants = tmp_path / 'grants.json'
    grants.write_text(json.dumps({'outgoing': {'slot:connection-router': 'k' * 64},
                                  'provider_endpoints': {'slot:connection-router': f'http://127.0.0.1:{server.server_port}'}}))
    monkeypatch.setenv('WIZARD_GRANTS_FILE', str(grants))
    FakeRouter.seen, FakeRouter.delay, FakeRouter.error = [], 0.0, ''
    FakeRouter.reply = {}
    yield FakeRouter
    server.shutdown()


SYNTH = {'genre': 'dark synthwave', 'neighbours': ['vaporwave', 'darksynth', 'chillwave'],
         'why': 'Slow tempo, heavy reverb, warbly minor-key retro synths, laid-back half-time drums.',
         'meaning': 'Synthwave is 80s-film synth music made now; darksynth is its harder, faster cousin.'}


def test_tag_merge_reads_the_uploaders_genre_from_the_title_and_the_artist_tags(hub):
    tid = add(hub, 'aaaaaaaaaaa', 'XXXDrug (Dark Vaporwave/Synthwave)', 'Zane Alexander')
    artist_tags(hub, 'Zane Alexander', {'synthwave': 1.0, 'american': 0.8, 'seen live': 0.5, 'retrowave': 0.4})
    tags, sources = hub.genre_tags(hub.track(tid), look_up=False)
    assert tags['vaporwave'] == 1.0 and tags['synthwave'] == 1.0  # written in the title by the uploader
    assert tags['retrowave'] == pytest.approx(0.36)
    assert 'american' not in tags and 'seen live' not in tags  # not genres
    assert sources == ['video title', 'MusicBrainz artist tags']


def test_a_style_word_that_is_only_the_songs_name_counts_a_little(hub):
    tid = add(hub, 'bbbbbbbbbbb', 'Trap', 'Gui Boratto', 'Electronic')
    artist_tags(hub, 'Gui Boratto', {'minimal techno': 1.0, 'techno': 0.9})
    tags, sources = hub.genre_tags(hub.track(tid), look_up=False)
    assert tags['trap'] == 0.35 and tags['minimal techno'] == 0.9
    assert tags['electronic'] == 0.6 and 'Apple Music genre' in sources


def test_related_artists_tags_are_named_as_such(hub):
    tid = add(hub, 'ccccccccccc', 'Song', 'Small Act')
    artist_tags(hub, 'Small Act', {'deep house': 0.8}, source='related')
    _, sources = hub.genre_tags(hub.track(tid), look_up=False)
    assert sources == ["related artists' tags"]


def test_ai_answer_is_shaped_and_cached_so_a_second_ask_never_calls_the_router(hub, router):
    tid = add(hub, 'aaaaaaaaaaa', 'XXXDrug (Dark Vaporwave/Synthwave)', 'Zane Alexander')
    router.reply = SYNTH
    first = hub.track_genre(hub.track(tid))
    assert first['state'] == 'ai' and first['cached'] is False
    assert first['genre'] == 'Dark synthwave' and first['neighbours'] == ['vaporwave', 'darksynth']  # at most two
    assert first['why'] and first['meaning'] and first['basis'] == 'tags'
    assert first['sources'] == ['video title']
    path, headers, body = router.seen[0]
    assert path == '/v1/models/curated-radio/run' and headers['X-Wizard-Grant'] == 'k' * 64
    assert set(body) == {'system', 'messages', 'max_tokens', 'stream'}
    assert 'Zane Alexander' in body['messages'][0]['content'] and 'vaporwave' in body['messages'][0]['content']
    second = hub.track_genre(hub.track(tid))
    assert second['cached'] is True and second['genre'] == 'Dark synthwave'
    assert len(router.seen) == 1  # served from the cache
    third = hub.track_genre(hub.track(tid), refresh=True)  # Retry asks again
    assert third['cached'] is False and len(router.seen) == 2


def test_well_tagged_deep_house_is_from_tags(hub, router):
    tid = add(hub, 'ddddddddddd', 'Rain', 'Kerri Chandler', 'Dance')
    artist_tags(hub, 'Kerri Chandler', {'deep house': 1.0, 'house': 0.8})
    router.reply = {'genre': 'Deep house', 'neighbours': ['garage house'], 'why': 'w', 'meaning': 'm'}
    got = hub.track_genre(hub.track(tid))
    assert got['genre'] == 'Deep house' and got['basis'] == 'tags'
    assert got['sources'] == ['MusicBrainz artist tags', 'Apple Music genre']


def test_no_tags_means_an_ai_guess(hub, router):
    tid = add(hub, 'eeeeeeeeeee', 'Untitled 4', 'Nobody Known')
    router.reply = {'genre': 'ambient', 'neighbours': [], 'why': 'w', 'meaning': 'm'}
    got = hub.track_genre(hub.track(tid))
    assert got['basis'] == 'ai_guess' and got['genre'] == 'Ambient' and got['sources'] == []


def test_no_ai_connection_gives_the_tags_alone_with_the_connect_hint(hub):
    tid = add(hub, 'aaaaaaaaaaa', 'XXXDrug (Dark Vaporwave/Synthwave)', 'Zane Alexander')
    got = hub.track_genre(hub.track(tid))
    assert got['state'] == 'tags' and got['hint'] == 'no_ai' and got['basis'] == 'tags'
    assert {got['genre'].lower(), *got['neighbours']} == {'synthwave', 'vaporwave'}
    assert not hub.db('SELECT 1 FROM track_genre')  # a tag answer is never kept: connecting an AI later answers fully


def test_no_tags_and_no_ai_is_no_style_info(hub):
    tid = add(hub, 'eeeeeeeeeee', 'Untitled 4', 'Nobody Known')
    got = hub.track_genre(hub.track(tid))
    assert got['state'] == 'none' and got['genre'] == '' and got['hint'] == 'no_ai'


def test_ai_error_is_the_same_as_no_ai(hub, router):
    tid = add(hub, 'aaaaaaaaaaa', 'XXXDrug (Dark Vaporwave/Synthwave)', 'Zane Alexander')
    router.error = 'provider_error'
    got = hub.track_genre(hub.track(tid))
    assert got['state'] == 'tags' and got['hint'] == 'ai_failed'
    none = hub.track_genre(hub.track(add(hub, 'eeeeeeeeeee', 'Untitled 4', 'Nobody Known')))
    assert none['state'] == 'none' and none['hint'] == 'ai_failed'


def test_ai_timeout_is_capped(hub, router, monkeypatch):
    monkeypatch.setattr(hub, 'GENRE_BUDGET', 1.0)
    tid = add(hub, 'aaaaaaaaaaa', 'XXXDrug (Dark Vaporwave/Synthwave)', 'Zane Alexander')
    router.delay, router.reply = 8.0, SYNTH
    began = time.monotonic()
    got = hub.track_genre(hub.track(tid))  # never waits for an AI that does not answer (at least 8 s, then tags)
    assert got['state'] == 'tags' and got['hint'] == 'ai_failed' and time.monotonic() - began < 10


def test_ask_model_gives_up_at_its_timeout(hub, router):
    router.delay, router.reply = 3.0, SYNTH
    began = time.monotonic()
    with pytest.raises(hub.CurateUnavailable):
        hub.ask_model('s', 'p', 100, timeout=1.0)
    assert time.monotonic() - began < 2.5


def test_identify_match_by_title_and_artist_and_by_query(hub, router):
    router.reply = SYNTH
    got = hub.genre_for({'title': ['XXXDrug (Dark Vaporwave/Synthwave)'], 'artist': ['Zane Alexander']})
    assert got['state'] == 'ai' and got['track']['id'] == ''
    assert hub.genre_for({'title': ['XXXDrug (Dark Vaporwave/Synthwave)'], 'artist': ['Zane Alexander']})['cached'] is True
    with pytest.raises(LookupError):
        hub.genre_for({'id': ['yt:zzzzzzzzzzz']})
    with pytest.raises(ValueError):
        hub.genre_for({})


def test_an_answer_made_before_the_artists_tags_came_in_is_asked_again_once_they_do(hub, router, monkeypatch):
    monkeypatch.setattr(hub, 'ONLINE', True)
    monkeypatch.setattr(hub, 'GENRE_LOOKUP', 0.2)
    gate = threading.Event()
    monkeypatch.setattr(hub, 'tag_artist', lambda name, title='': gate.wait(5))
    monkeypatch.setattr(hub, 'itunes_genre', lambda title, artist: '')
    tid = add(hub, 'ddddddddddd', 'Rain', 'Kerri Chandler')
    router.reply = {'genre': 'Deep house', 'neighbours': [], 'why': 'w', 'meaning': 'm'}
    began = time.monotonic()
    got = hub.track_genre(hub.track(tid))
    assert got['state'] == 'ai' and got['basis'] == 'ai_guess' and time.monotonic() - began < 3
    assert hub.track_genre(hub.track(tid))['cached'] is True  # still no tags (MusicBrainz busy): the kept answer
    gate.set()
    artist_tags(hub, 'Kerri Chandler', {'deep house': 1.0})
    again = hub.track_genre(hub.track(tid))
    assert again['cached'] is False and again['basis'] == 'tags' and len(router.seen) == 2
    assert hub.track_genre(hub.track(tid))['cached'] is True and len(router.seen) == 2
    assert 'waiting' not in again


def test_a_busy_musicbrainz_is_not_remembered_as_no_tags(hub, monkeypatch):
    import urllib.error
    monkeypatch.setattr(hub, 'ONLINE', True)
    monkeypatch.setattr(hub, 'MB_MIN_GAP', 0)
    monkeypatch.setattr(hub.time, 'sleep', lambda s: None)

    def busy(req, timeout=10):
        raise urllib.error.HTTPError(req.full_url, 503, 'busy', {}, None)
    monkeypatch.setattr(hub, 'online_urlopen', busy)
    with pytest.raises(urllib.error.URLError):
        hub.tag_artist('Kerri Chandler', 'Rain')
    assert hub.artist_styles(hub._key('Kerri Chandler')) is None  # asked again next time


def test_one_lookup_per_artist_while_it_runs(hub, monkeypatch):
    calls, gate = [], threading.Event()
    jobs = [hub._genre_lookup('artist:x', lambda: (calls.append(1), gate.wait(2))) for _ in range(3)]
    assert jobs[0] is jobs[1] is jobs[2]
    gate.set(); jobs[0].join(2)
    assert calls == [1] and 'artist:x' not in hub._genre_lookups
