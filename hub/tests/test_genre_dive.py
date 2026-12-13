"""Deeper dive on the style answer (wizard-music#153): Search app + AI through the router, cached, every failure state."""
import importlib
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

ZANE = ('yt:aaaaaaaaaaa', 'XXXDrug (Dark Vaporwave/Synthwave)', 'Zane Alexander')
RESULTS = [
    {'title': 'Zane Alexander - XXXDrug | Discogs', 'url': 'https://www.discogs.com/release/1-XXXDrug', 'snippet': 'Style: Darksynth, Synthwave'},
    {'title': 'r/darksynth: Zane Alexander is underrated', 'url': 'https://www.reddit.com/r/darksynth/comments/x/', 'snippet': 'Heavy darksynth, slow and grimy.'},
]


class Fake:
    """A Search app (/api/web) and a Connection Router (/v1/models/<feature>/run) in one local server."""

    def __init__(self):
        self.searches, self.runs, self.results, self.answer, self.search_delay, self.search_status = [], [], list(RESULTS), None, 0, 200
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                u = urlparse(self.path)
                if u.path != '/api/web':
                    self.send_error(404)
                    return
                fake.searches.append(parse_qs(u.query)['q'][0])
                time.sleep(fake.search_delay)
                body = json.dumps({'results': fake.results}).encode()
                self.send_response(fake.search_status)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                fake.runs.append(body)
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                text = json.dumps(fake.answer)
                self.wfile.write(f'data: {json.dumps({"type": "delta", "text": text})}\n\ndata: {{"type": "done"}}\n\n'.encode())

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.server.server_port}'


@pytest.fixture
def fake():
    f = Fake()
    f.answer = {'found': True, 'genre': 'darksynth', 'points': ['Listeners call it darksynth', 'Slow, grimy synth bass'], 'sources': [2, 1, 9]}
    yield f
    f.server.shutdown()


@pytest.fixture
def hub(monkeypatch, tmp_path):
    monkeypatch.setenv('WIZARD_MUSIC_HUB_HOME', str(tmp_path))
    monkeypatch.setenv('WIZARD_MUSIC_LIBRARY', str(tmp_path / 'lib'))
    for name in ('WIZARD_MUSIC_ROUTER_URL', 'WIZARD_GRANTS_FILE', 'WIZARD_MUSIC_SEARCH_URL'):
        monkeypatch.delenv(name, raising=False)
    root = str(Path(__file__).resolve().parents[1])
    sys.path.insert(0, root)
    for name in ('hub', 'genre_dive'):
        sys.modules.pop(name, None)
    module = importlib.import_module('hub')
    module.ONLINE = True
    yield module
    module._db.close()
    sys.path.remove(root)


def connect(monkeypatch, tmp_path, fake, search=True, ai=True):
    endpoints = {}
    if search:
        endpoints['slot:web-search'] = fake.url
    if ai:
        endpoints['slot:connection-router'] = fake.url
    grants = tmp_path / 'grants.json'
    grants.write_text(json.dumps({'outgoing': {'slot:connection-router': 'k'}, 'provider_endpoints': endpoints}))
    monkeypatch.setenv('WIZARD_GRANTS_FILE', str(grants))


def song():
    return {'id': ZANE[0], 'title': ZANE[1], 'artist': ZANE[2], 'album': ''}


def test_dive_cites_only_real_search_results_and_says_when_listeners_differ(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert out['state'] == 'ok' and out['cached'] is False
    assert out['genre'] == 'darksynth' and out['differs'] is True
    assert out['note'] == 'Tags say synthwave; listeners mostly call it darksynth.'
    assert out['sources'] == [{'title': RESULTS[1]['title'], 'url': RESULTS[1]['url']}, {'title': RESULTS[0]['title'], 'url': RESULTS[0]['url']}]
    assert out['discussion'] == ['Listeners call it darksynth', 'Slow, grimy synth bass']
    assert sorted(fake.searches) == ['Zane Alexander XXXDrug genre', 'Zane Alexander genre style']
    prompt = fake.runs[0]['messages'][0]['content']
    assert 'Genre from its tags: synthwave' in prompt and RESULTS[0]['url'] in prompt


def test_second_dive_is_served_from_cache_and_retry_asks_again(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    hub.genre_dive.dive(song(), 'synthwave')
    again = hub.genre_dive.dive(song(), 'synthwave')
    assert again['cached'] is True and again['genre'] == 'darksynth'
    assert len(fake.runs) == 1 and len(fake.searches) == 2
    peek = hub.genre_dive.dive(song(), 'synthwave', peek=True)
    assert peek['cached'] is True and len(fake.searches) == 2
    fresh = hub.genre_dive.dive(song(), 'synthwave', refresh=True)
    assert fresh['cached'] is False and len(fake.runs) == 2


def test_no_search_app_says_what_to_connect(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake, search=False)
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert out['state'] == 'unavailable' and out['connect']['what'] == 'search' and out['connect']['url']
    assert hub.genre_dive.dive(song(), 'synthwave', peek=True)['state'] == 'unavailable'
    assert fake.searches == [] and fake.runs == []


def test_no_ai_says_connect_an_ai_in_connection_router(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake, ai=False)
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert out['state'] == 'unavailable' and out['connect']['what'] == 'ai'
    assert 'Connection Router' in out['message'] and fake.searches == []


def test_nothing_found_keeps_the_fast_answer(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    fake.results = []
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert out == {'state': 'none', 'message': 'No discussions found for this song', 'cached': False}
    assert fake.runs == []  # no results, no AI call
    fake.results = list(RESULTS)
    fake.answer = {'found': False, 'genre': '', 'points': [], 'sources': []}
    out = hub.genre_dive.dive(song(), 'synthwave', refresh=True)
    assert out['state'] == 'none' and out['message'] == 'No discussions found for this song'


def test_slow_search_gives_a_plain_error_within_the_cap(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    monkeypatch.setattr(hub.genre_dive, 'SEARCH_CAP', 0.3)
    fake.search_delay = 1.5
    started = time.time()
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert time.time() - started < 1.5
    assert out['state'] == 'error' and 'Try again' in out['message']
    assert hub.genre_dive.cached(ZANE[0]) is None  # an error is never cached, Retry runs it again


def test_search_down_is_an_error_not_nothing_found(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    fake.search_status = 502
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert out['state'] == 'error'


def test_online_sources_off_never_searches(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    hub.ONLINE = False
    out = hub.genre_dive.dive(song(), 'synthwave')
    assert out['state'] == 'unavailable' and out['connect']['what'] == 'online' and 'Online sources' in out['message']
    assert fake.searches == []


def test_page_route_resolves_the_song_and_compares_with_the_fast_answer(hub, fake, monkeypatch, tmp_path):
    connect(monkeypatch, tmp_path, fake)
    hub.db('INSERT INTO tracks VALUES(?,?,?,?,?,?,?,?,?)', (ZANE[0], ZANE[1], ZANE[2], '', 300000, '', 'youtube', '', 0))
    monkeypatch.setattr(hub, 'track_genre', lambda t, refresh=False: {'genre': 'Synthwave', 'state': 'ai'})
    peek = hub.genre_deep_for({'id': [ZANE[0]], 'peek': ['1']})
    assert peek['state'] == 'ready' and fake.searches == []
    out = hub.genre_deep_for({'id': [ZANE[0]]})
    assert out['note'] == 'Tags say synthwave; listeners mostly call it darksynth.' and out['track']['id'] == ZANE[0]
    # An Identify match (title and artist, no id) is kept under the fast answer's own key
    match = hub.genre_deep_for({'title': ['Other Song'], 'artist': ['Zane Alexander']})
    assert match['state'] == 'ok' and hub.genre_dive.cached('q:' + hub._key('Zane Alexander') + '|' + hub._key('Other Song'))
