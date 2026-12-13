# wizard-music#154: Your genres. Liked songs are tagged with 1 to 3 genres from the tags the box keeps, grouped into
# top-level families, browsable per genre; the owner's fixes win and outlive re-tags and restarts.
import importlib
import io
import json
from pathlib import Path
import sys
import time

import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture
def hub(tmp_path, monkeypatch):
    monkeypatch.setenv('WIZARD_MUSIC_HUB_HOME', str(tmp_path))
    monkeypatch.setenv('WIZARD_MUSIC_ONLINE', '0')
    import hub as h
    h = importlib.reload(h)
    yield h
    h._db.close()


def add(hub, n, title, artist, liked=1, at=None):
    tid = f'yt:song{n:07d}'
    hub.db('INSERT INTO tracks VALUES(?,?,?,?,?,?,?,?,?)', (tid, title, artist, '', 200000, '', 'youtube', '', 0))
    if liked:
        hub.db('INSERT INTO likes(id,value,at) VALUES(?,?,?)', (tid, liked, at if at is not None else 1000 + n))
    return tid


def styles(hub, artist, tags, source='musicbrainz'):
    hub.db('INSERT OR REPLACE INTO artist_styles VALUES(?,?,?,?,?)', (hub._key(artist), artist, json.dumps(tags), source, 0))
    hub._liked_genres_cache['at'] = 0.0


def library(hub):
    styles(hub, 'Kavinsky', {'synthwave': 1, 'outrun': .8, 'electronic': .6})
    styles(hub, 'Carpenter Brut', {'darksynth': 1, 'synthwave': .7})
    styles(hub, 'Darren Phillips', {'deep house': 1, 'house': .6})
    styles(hub, 'Lane 8', {'deep house': 1, 'melodic house': .9, 'progressive house': .5})
    styles(hub, 'Miles Davis', {'jazz': 1, 'cool jazz': .8, 'bebop': .5})
    styles(hub, 'Nobody Known', {})
    return {
        'nightcall': add(hub, 1, 'Nightcall', 'Kavinsky'),
        'turbo': add(hub, 2, 'Turbo Killer', 'Carpenter Brut'),
        'velvet': add(hub, 3, 'Velvet Skies', 'Darren Phillips'),
        'brightest': add(hub, 4, 'Brightest Lights', 'Lane 8'),
        'sowhat': add(hub, 5, 'So What', 'Miles Davis'),
        'demo': add(hub, 6, 'Untitled Demo', 'Nobody Known'),
        'disliked': add(hub, 7, 'Odd one', 'Kavinsky', liked=-1),
    }


def chips(hub):
    return {c['genre']: c for c in hub.liked_genres()['genres']}


def test_family_grouping_counts_and_untagged_last(hub):
    library(hub)
    got = hub.liked_genres()
    names = [c['genre'] for c in got['genres']]
    assert names[:2] == ['synthwave', 'deep house'] and names[-1] == 'untagged'
    by = chips(hub)
    assert by['synthwave']['count'] == 2 and {s['genre'] for s in by['synthwave']['subs']} == {'outrun', 'darksynth'}
    assert by['deep house']['count'] == 2 and 'house' not in by  # the wider family steps aside
    assert by['melodic house']['count'] == 1  # Lane 8 is also melodic house: a style of its own in STYLE_FAMILIES
    assert 'electronic' not in by  # Kavinsky is synthwave, not also "electronic"
    assert by['jazz']['subs'][0]['genre'] == 'cool jazz'
    assert by['untagged']['count'] == 1 and by['untagged']['label'] == 'Untagged'
    # every liked song is under a genre or Untagged; the disliked one is nowhere
    liked = {t['id'] for t in hub.liked_all()}
    seen = set()
    for chip in got['genres']:
        seen |= {t['id'] for t in hub.liked_by_genre(chip['genre'])['tracks']}
    assert seen == liked and got['total'] == len(liked) == 6 and got['tagged'] + got['untagged'] == got['total']


def test_sub_style_view_and_labels(hub):
    ids = library(hub)
    view = hub.liked_by_genre('Synthwave', 'darksynth')
    assert view['label'] == 'Synthwave' and view['subLabel'] == 'Darksynth' and [t['id'] for t in view['tracks']] == [ids['turbo']]
    assert [t['id'] for t in hub.liked_by_genre('outrun')['tracks']] == [ids['turbo'], ids['nightcall']]  # a sub names its family
    assert hub.liked_by_genre('synth-wave')['genre'] == 'synthwave'
    with pytest.raises(LookupError):
        hub.liked_by_genre('polka')


@pytest.mark.parametrize('tag,top', [('Hip-Hop', 'hip hop'), ('R&B', 'r&b and soul'), ('acid house', 'house'), ('k-pop', 'pop'),
                                     ('Retro Wave', 'synthwave'), ('british', ''), ('80s', ''), ('dark synthwave', 'synthwave'),
                                     ('lo-fi hip hop', 'lofi'), ('lo fi', 'lofi'), ('symphonic metal', 'metal'),
                                     ('chillsynth', 'synthwave'), ('tech house', 'house'), ('Hip-Hop/Rap', 'hip hop'),
                                     ('Drum & Bass', 'drum and bass'), ('mallsoft', 'vaporwave')])
def test_genre_top(hub, tag, top):
    assert hub.genre_top(tag) == top


def test_families_are_style_families(hub):
    # one map: every style voice collections know is a top-level genre, and its members sit under a style that lists them
    for style, family in hub.STYLE_FAMILIES.items():
        assert hub.genre_top(style) == style
        for tag, weight in family.items():
            if weight >= hub.GENRE_MEMBER_AT:
                assert tag in hub.STYLE_FAMILIES or hub.STYLE_FAMILIES[hub.genre_top(tag)].get(tag, 0) >= weight
    # what a person says maps the same way for a voice collection and a chip
    for said in ('lo fi', 'synth wave', 'dnb', 'trip-hop'):
        assert hub.genre_top(said) == hub.style_request(said)
    assert not set(hub.GENRE_PARENT) - set(hub.GENRE_BROAD) - {t for b in hub.GENRE_BROAD.values() for t in b} - \
        set(hub.STYLE_FAMILIES) - {t for f in hub.STYLE_FAMILIES.values() for t in f}


def test_wider_style_steps_aside(hub):
    styles(hub, 'Melodic', {'melodic techno': 1, 'techno': .8})
    styles(hub, 'Both', {'melodic house': 1, 'melodic techno': 1})
    a = add(hub, 1, 'A', 'Melodic')
    b = add(hub, 2, 'B', 'Both')
    assert [g for g, _ in hub.auto_genres(hub.track(a))] == ['melodic techno']  # techno holds melodic techno fully
    assert sorted(g for g, _ in hub.auto_genres(hub.track(b))) == ['melodic house', 'melodic techno']  # near twins stay


def test_at_most_three_genres_and_title_and_file_tags(hub):
    styles(hub, 'Everything', {'jazz': 1, 'rock': .9, 'pop': .8, 'metal': .7, 'techno': .6})
    tid = add(hub, 1, 'All of it', 'Everything')
    assert [g for g, _ in hub.auto_genres(hub.track(tid))] == ['jazz', 'rock', 'pop']
    own = add(hub, 2, 'Own file', 'Me')
    hub.db('INSERT INTO file_genres VALUES(?,?)', (own, 'Drum & Bass'))
    hub.db('INSERT OR REPLACE INTO file_genres VALUES(?,?)', (own, 'Drum and Bass'))
    assert hub.liked_by_genre('drum and bass')['tracks'][0]['id'] == own


def test_manual_fix_wins_and_survives_retag_and_restart(hub, tmp_path):
    ids = library(hub)
    hub.set_genre_fix(ids['velvet'], 'deep house', 'not')
    assert ids['velvet'] not in {t['id'] for t in hub.liked_by_genre('deep house')['tracks']}
    assert ids['velvet'] in {t['id'] for t in hub.liked_by_genre('house')['tracks']}  # the wider genre comes back
    hub.set_genre_fix(ids['velvet'], 'Downtempo', 'add')
    hub.set_genre_fix(ids['demo'], 'outrun', 'add')  # a sub-style lands in its family, with the sub kept
    assert ids['velvet'] in {t['id'] for t in hub.liked_by_genre('downtempo')['tracks']}
    assert ids['demo'] in {t['id'] for t in hub.liked_by_genre('synthwave', 'outrun')['tracks']}
    assert 'untagged' not in chips(hub)
    # a re-tag run: the artist is looked up again and tagged deep house again
    hub.db('DELETE FROM artist_styles WHERE key=?', (hub._key('Darren Phillips'),))
    hub.mb_artist_tags = lambda name, title='': {'deep house': 1, 'house': .6}
    hub.tag_artist('Darren Phillips', 'Velvet Skies')
    hub._liked_genres_cache['at'] = 0.0
    assert ids['velvet'] not in {t['id'] for t in hub.liked_by_genre('deep house')['tracks']}
    # a hub restart: the fixes are in the database
    hub._db.close()
    h = importlib.reload(hub)
    assert ids['velvet'] not in {t['id'] for t in h.liked_by_genre('deep house')['tracks']}
    assert ids['velvet'] in {t['id'] for t in h.liked_by_genre('downtempo')['tracks']}
    with pytest.raises(ValueError):
        h.set_genre_fix(ids['velvet'], 'jazz', 'maybe')
    with pytest.raises(LookupError):
        h.set_genre_fix('yt:nope0000000', 'jazz', 'add')


def test_many_genres_fold_into_other(hub):
    tops = hub.GENRE_ORDER[:15]
    for i, top in enumerate(tops):
        styles(hub, f'Artist {i}', {top: 1})
        for j in range(15 - i):  # sizes 15, 14, ... so the order is known
            add(hub, i * 100 + j, f'Song {i} {j}', f'Artist {i}')
    got = hub.liked_genres()['genres']
    assert len(got) == hub.GENRE_CHIPS and got[-1]['genre'] == 'other'
    assert [s['genre'] for s in got[-1]['subs']] == tops[11:]
    assert hub.liked_by_genre('other', tops[12])['count'] == 3
    folded = hub.liked_by_genre(tops[12])  # found by its own name too (MCP, open links)
    assert folded['genre'] == 'other' and folded['sub'] == tops[12] and folded['count'] == 3
    add(hub, 9999, 'No tags', 'Nobody Known')  # Untagged takes one of the 12 chips too
    hub._liked_genres_cache['at'] = 0.0
    got = hub.liked_genres()['genres']
    assert len(got) == hub.GENRE_CHIPS and [c['genre'] for c in got[-2:]] == ['other', 'untagged']
    assert [s['genre'] for s in got[-2]['subs']] == tops[10:]


def test_scan_keeps_file_genre_and_forgets_removed_files(hub, tmp_path):
    from tinytag import TinyTag  # noqa: F401  (the scan reads tags with it)
    hub.LIBRARY = tmp_path / 'lib'
    hub.LIBRARY.mkdir()
    song = hub.LIBRARY / 'a.mp3'
    song.write_bytes(b'')
    hub.scan_library()
    tid = hub.db("SELECT id FROM tracks WHERE source='library'")[0][0]
    assert hub.db('SELECT COUNT(*) FROM file_genres WHERE id=?', (tid,))[0][0] == 1
    song.unlink()
    hub.scan_library()
    assert hub.db('SELECT COUNT(*) FROM file_genres')[0][0] == 0


class Fake:
    @staticmethod
    def make(hub):
        class F(hub.Handler):
            def __init__(self, method, path, body=None):
                raw = json.dumps(body).encode() if body is not None else b''
                self.command, self.path, self.rfile, self.wfile = method, path, io.BytesIO(raw), io.BytesIO()
                self.headers = {'Content-Length': str(len(raw)), 'Authorization': f'Bearer {hub.TOKEN}'}
                self.status = None

            def send_response(self, code, message=None):
                self.status = code

            def send_header(self, *a):
                pass

            def end_headers(self):
                pass

        def call(method, path, body=None):
            h = F(method, path, body)
            (h.do_POST if method == 'POST' else h.do_GET)()
            return h.status, json.loads(h.wfile.getvalue() or b'null')
        return call


def test_tag_on_like_and_unlike_through_http(hub, monkeypatch):
    call = Fake.make(hub)
    queued = []
    monkeypatch.setattr(hub, 'queue_style', lambda name, title='', front=False: queued.append((name, front)))
    monkeypatch.setattr(hub, 'queue_info', lambda *a, **k: None)
    tid = add(hub, 1, 'Nightcall', 'Kavinsky', liked=0)
    assert call('GET', '/api/liked/genres')[1]['total'] == 0
    assert call('POST', '/api/feedback', {'id': tid, 'action': 'like'})[0] == 200
    assert queued == [('Kavinsky', True)]  # the new like's artist is looked up next, ahead of any backfill
    assert call('GET', '/api/liked/genres')[1]['genres'][0]['genre'] == 'untagged'
    hub.db('INSERT INTO artist_styles VALUES(?,?,?,?,?)', (hub._key('Kavinsky'), 'Kavinsky', json.dumps({'synthwave': 1}), 'musicbrainz', 0))
    hub._liked_genres_cache['at'] = 0.0  # what the lookup worker does when it finishes
    status, got = call('GET', '/api/liked/genres')
    assert status == 200 and got['genres'][0]['genre'] == 'synthwave' and got['untagged'] == 0
    status, view = call('GET', '/api/liked/genre?name=synthwave')
    assert status == 200 and view['tracks'][0]['id'] == tid and view['tracks'][0]['genres'] == ['Synthwave']
    assert call('POST', '/api/feedback', {'id': tid, 'action': 'unlike'})[0] == 200
    assert call('GET', '/api/liked/genres')[1]['genres'] == []
    assert call('GET', '/api/liked/genre?name=synthwave')[0] == 404
    assert call('POST', '/api/liked/genre-fix', {'id': tid, 'genre': 'jazz', 'how': 'add'})[0] == 200
    assert call('POST', '/api/liked/genre-fix', {'id': tid, 'genre': '', 'how': 'add'})[0] == 400
    assert call('POST', '/api/liked/genre-fix', {'id': 'yt:nope0000000', 'genre': 'jazz', 'how': 'add'})[0] == 404


def test_backfill_keeps_musicbrainz_at_one_request_per_second(hub, monkeypatch):
    for i, artist in enumerate(['Kavinsky', 'Lane 8', 'Miles Davis']):
        add(hub, i, f'Song {i}', artist)
    monkeypatch.setattr(hub, 'ONLINE', True)
    monkeypatch.setattr(hub, 'require_online', lambda: None)
    monkeypatch.setattr(hub, 'related_artists', lambda name: [])
    events = []

    class Answer(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def urlopen(req, timeout=10):
        events.append(('call', req.full_url))
        return Answer(json.dumps({'recordings': [], 'artists': []}).encode())
    monkeypatch.setattr(hub, 'online_urlopen', urlopen)
    monkeypatch.setattr(hub.time, 'sleep', lambda s: events.append(('sleep', s)))
    add(hub, 9, 'Skipped a lot', 'Bonobo')
    for k in range(8):
        hub.db('INSERT INTO plays VALUES(?,?,?)', ('yt:song0000009', 50 + k, 'skipped'))
    hub.backfill_styles()
    assert {name for name, _ in hub._style_q} == {'Kavinsky', 'Lane 8', 'Miles Davis', 'Bonobo'}  # every like
    while hub._style_q:  # the one lookup worker, run inline
        hub.tag_artist(*hub._style_q.popleft())
    calls = [i for i, e in enumerate(events) if e[0] == 'call']
    assert len(calls) >= 3 and all(events[i][1].startswith('https://musicbrainz.org/ws/2/') for i in calls)
    for a, b in zip(calls, calls[1:]):  # every MusicBrainz request waits at least a second before the next
        assert sum(s for kind, s in events[a + 1:b] if kind == 'sleep') >= 1.0
    assert hub.MB_MIN_GAP >= 1.0


def test_your_genres_are_not_playlists(hub):
    library(hub)
    assert hub.song_playlists() == [] and hub.saved_playlists() == []


def test_tags_come_from_the_what_style_source(hub):
    # one tag source with What style is this? (wizard-music#152): a genre written beside the title counts
    tid = add(hub, 1, 'Velvet Skies (Deep House Mix)', 'Someone New')
    assert hub.liked_by_genre('deep house')['tracks'][0]['id'] == tid
    # Your genres also keeps family tags the card's word list misses; the card's own tags stay as they were
    styles(hub, 'Kavinsky', {'outrun': 1})
    t = hub.track(add(hub, 2, 'Nightcall', 'Kavinsky'))
    assert 'outrun' not in hub.genre_tags(t, look_up=False)[0]
    assert 'outrun' in hub.song_tags(t) and hub.auto_genres(t) == [('synthwave', 'outrun')]
