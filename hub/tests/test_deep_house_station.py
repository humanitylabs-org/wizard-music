"""Deep House station: one steady deep house sound, like a YouTube "deep house mix" (wizard-music#125)."""
import importlib
import json
import sys
from pathlib import Path

import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

SONGS = {  # id: (title, artist, genre, artist tags or None for "not looked up yet", bpm or None for "not measured")
    "yt:deep1": ("Rust", "Ben Böhmer", "Electronic", {"deep house": 1.0, "melodic house": 1.0}, 123.5),
    "yt:deep2": ("Rise", "Lynnic", "Electronic", {"deep house": 1.0}, 122.0),
    "yt:deep3": ("Make Me Feel", "oskar med k", "House", {"deep house": 1.0}, 121.0),
    "yt:deep4": ("Drift With Me", "Smoke Mood", "Dance", {"deep house": 1.0}, 120.0),
    "yt:deep5": ("Velvet Skies", "Darren Phillips", "Dance", {"deep house": 1.0}, 119.0),
    "yt:deep6": ("Low Light Fever", "DJ YC1977", "Dance", {"deep house": 1.0}, 118.5),
    "yt:slow": ("I Ain't Gonna Be The First To Cry", "Bob Moses", "Electronic", {"deep house": 1.0}, 101.0),
    "yt:fast": ("Two times", "Vibfy", "Dance", {"deep house": 1.0}, 150.0),
    "yt:half": ("Half Time", "Half Timer", "Dance", {"deep house": 1.0}, 61.0),  # read at half time: 122
    "yt:tech": ("Somebody", "FISHER, Chris Lake", "Dance", {"tech house": 1.0, "house": 1.0}, 124.0),
    "yt:party": ("Rasputin", "Majestic, Boney M.", "Dance", {"garage house": 1.0, "house": 1.0, "edm": 1.0}, 122.0),
    "yt:rock": ("Dracula", "Tame Impala", "Alternative", {"psychedelic rock": 1.0}, 120.0),
    "yt:hiphop": ("Passionfruit", "Drake", "Hip-Hop/Rap", None, 112.0),
    "yt:nobeat": ("Ambient Intro", "Lane 8", "Electronic", {"deep house": 1.0}, 0.0),  # tried: no clear beat
}
DEEP = {"yt:deep1", "yt:deep2", "yt:deep3", "yt:deep4", "yt:deep5", "yt:deep6", "yt:half"}
NOT_DEEP = {"yt:tech", "yt:party", "yt:rock", "yt:hiphop"}
OUT_OF_BAND = {"yt:slow", "yt:fast"}


@pytest.fixture
def hub(tmp_path, monkeypatch):
    monkeypatch.setenv("WIZARD_MUSIC_HUB_HOME", str(tmp_path))
    monkeypatch.setenv("WIZARD_MUSIC_ONLINE", "0")
    import hub as h
    h = importlib.reload(h)
    for tid, (title, artist, genre, tags, bpm) in SONGS.items():
        h.db("INSERT INTO tracks(id,title,artist,album,duration_ms,thumb,source,path,updated) VALUES(?,?,?,?,?,?,?,?,?)",
             (tid, title, artist, "", 200000, "", "yt", "", 0))
        if genre:
            h.db("INSERT INTO track_info(id,genre,similar,at) VALUES(?,?,?,?)", (tid, genre, None, 0))
        if tags is not None:
            for name in h.artist_names(artist):
                h.db("INSERT OR REPLACE INTO artist_styles(key,name,tags,source,at) VALUES(?,?,?,?,?)",
                     (h._key(name), name, json.dumps(tags), "musicbrainz", 0))
        if bpm is not None:
            h.db("INSERT INTO tempo(id,bpm,source,at) VALUES(?,?,?,?)", (tid, bpm, "preview", 1e12))
    h.real_measure_tempo = h.measure_tempo
    monkeypatch.setattr(h, "measure_tempo", lambda tid: None)  # nothing leaves the test
    yield h
    h._db.close()


def bpm(h, t):
    return h.in_band(h.tempo_of(t["id"]), (118, 124))


def start(h, monkeypatch, seed="yt:deep1"):
    ids = list(SONGS)
    monkeypatch.setattr(h, "_radio_from", lambda tid: [i for i in ids if i != tid])
    out = h.create_station({"trackId": seed, "label": "Deep house", "queue": [i for i in ids if i != seed],
                            "pool": ["yt:deep1", "yt:deep2", "yt:deep3"], "style": "deep house", "tempo": [118, 124]})
    return out, out["tracks"] + h.station_more(out["station"]["id"], 10)


def test_steady_station_plays_only_deep_house_in_the_band(hub, monkeypatch):
    out, served = start(hub, monkeypatch)
    ids = {t["id"] for t in served}
    assert not ids & NOT_DEEP, "a blocked style got in"
    assert not ids & OUT_OF_BAND, "a song outside 118-124 BPM got in"
    assert DEEP <= ids
    for t in served:
        assert hub.tempo_of(t["id"]) is None or bpm(hub, t), t


def test_no_two_songs_in_a_row_differ_by_more_than_4_bpm(hub, monkeypatch):
    _, served = start(hub, monkeypatch)
    known = [bpm(hub, t) for t in served if bpm(hub, t)]
    assert len(known) >= 6
    assert max(abs(a - b) for a, b in zip(known, known[1:])) <= hub.TEMPO_STEP_MAX


def test_next_song_steps_within_3_bpm_before_taking_a_bigger_step(hub):
    # 118.5 is queued first, but from 123.5 that is a 5 BPM jump: 122 (2 away) plays first, and every step stays within 3.
    state = {"seed": "yt:deep1", "queue": ["yt:deep6", "yt:deep4", "yt:deep2", "yt:deep3"], "played": ["yt:deep1"],
             "tempo": [118, 124], "style": "deep house", "pool": [], "bpm": 123.5}
    out = []
    hub._tempo_pick(state, 4, [], hub.taste_profile(), out)
    got = [hub.tempo_of(t["id"]) for t in out]
    assert got[0] == 122.0 and len(got) == 4
    assert all(abs(a - b) <= hub.TEMPO_STEP for a, b in zip([123.5] + got, got)), got


def test_a_song_too_far_from_the_last_waits(hub):
    state = {"seed": "yt:deep1", "queue": ["yt:deep6"], "played": ["yt:deep1"], "tempo": [118, 124],
             "style": "deep house", "pool": [], "bpm": 123.5}
    out = []
    hub._tempo_pick(state, 4, [], hub.taste_profile(), out)
    assert out == [] and state["queue"] == ["yt:deep6"]  # 6 BPM from the last song: kept for later, not played now


def test_songs_without_a_measured_beat_never_play(hub, monkeypatch):
    # The tester heard Ben Böhmer "Martin" (no clear beat in its preview, really 116.5) right before a 123 BPM song.
    _, served = start(hub, monkeypatch)
    assert "yt:nobeat" not in [t["id"] for t in served]


def add(hub, tid, artist, bpm, genres, tags=None):
    hub.db("INSERT INTO tracks(id,title,artist,album,duration_ms,thumb,source,path,updated) VALUES(?,?,?,?,?,?,?,?,?)",
           (tid, tid, artist, "", 200000, "", "yt", "", 0))
    hub.db("INSERT INTO tempo(id,bpm,source,at,genres) VALUES(?,?,?,?,?)",
           (tid, bpm, "preview", 1e12, None if genres is None else json.dumps(genres)))
    if tags is not None:
        hub.db("INSERT OR REPLACE INTO artist_styles(key,name,tags,source,at) VALUES(?,?,?,?,?)",
               (hub._key(artist), artist, json.dumps(tags), "musicbrainz", 0))


def test_unknown_artists_play_only_when_the_catalog_files_them_all_electronic(hub):
    # What got through in the tester's run: pop, K-pop and The Chainsmokers, artists not looked up yet, in band.
    add(hub, "yt:pop", "Olivia Dean", 121.0, ["pop"])
    add(hub, "yt:kpop", "CORTIS", 121.0, ["asian music", "k-pop"])
    add(hub, "yt:chain", "The Chainsmokers", 121.0, ["electro", "dubstep", "dance", "pop"])
    add(hub, "yt:electro", "moodsketch", 121.0, ["electro"])
    add(hub, "yt:nomatch", "MonoVibe", 121.0, None)  # not in the catalog: waits for its artist lookup
    add(hub, "yt:other", "Swedish House Mafia", 121.0, ["dance"], {"progressive house": 1.0, "electro house": 1.0})
    add(hub, "yt:ameno", "VDJ Smile", 122.7, ["electro", "dance"])
    hub.db("UPDATE tracks SET title='Ameno (Electro House)' WHERE id='yt:ameno'")
    add(hub, "yt:jersey", "nissi", 121.0, ["dance"])
    hub.db("UPDATE tracks SET title='#JerseyClub (Slowed)' WHERE id='yt:jersey'")
    state = {"seed": "yt:deep1", "queue": ["yt:pop", "yt:kpop", "yt:chain", "yt:electro", "yt:nomatch", "yt:other",
                                           "yt:ameno", "yt:jersey"],
             "played": ["yt:deep1"], "tempo": [118, 124], "style": "deep house", "pool": [], "bpm": 121.0}
    out = []
    hub._tempo_pick(state, 10, [], hub.taste_profile(), out)
    assert [t["id"] for t in out] == ["yt:electro"]
    assert state["queue"] == ["yt:nomatch"]


def test_a_station_with_nothing_new_brings_back_its_own_songs(hub, monkeypatch):
    out, served = start(hub, monkeypatch)
    sid = out["station"]["id"]
    monkeypatch.setattr(hub, "_radio_from", lambda tid: [])
    state = json.loads(hub.db("SELECT state FROM stations WHERE id=?", (sid,))[0][0])
    state["played"] += [f"yt:later{i}" for i in range(12)]  # an hour later: its own songs are not just-heard any more
    state["bpm"] = 121.0
    hub.db("UPDATE stations SET state=? WHERE id=?", (json.dumps(state), sid))
    more = hub.station_more(sid, 5)
    assert more and all(hub.in_band(hub.tempo_of(t["id"]), (118, 124)) for t in more)


def test_songs_still_being_measured_wait(hub, monkeypatch):
    hub.db("DELETE FROM tempo WHERE id='yt:deep3'")
    hub._tempo_pending.add("yt:deep3")
    state = {"seed": "yt:deep1", "queue": ["yt:deep3", "yt:deep2"], "played": ["yt:deep1"], "tempo": [118, 124],
             "style": "deep house", "pool": [], "bpm": 124.0}
    out = []
    hub._tempo_pick(state, 5, [], hub.taste_profile(), out)
    assert [t["id"] for t in out] == ["yt:deep2"]
    assert state["queue"] == ["yt:deep3"]  # still queued for the next refill
    hub._tempo_pending.discard("yt:deep3")


def test_half_time_reading_counts_in_band():
    import hub as h
    assert h.in_band(61.0, (118, 124)) == 122.0
    assert h.in_band(240.0, (118, 124)) == 120.0
    assert h.in_band(126.0, (118, 124)) is None
    assert h.in_band(124.0, (118, 124)) is None and h.in_band(117.9, (118, 124)) is None  # too close to call
    assert h.in_band(None, (118, 124)) is None


def test_other_stations_keep_their_songs(hub):
    ids = list(SONGS)
    out = hub.create_station({"trackId": "yt:deep1", "label": "radio", "queue": [i for i in ids if i != "yt:deep1"]})
    got = {t["id"] for t in out["tracks"]}
    assert {"yt:hiphop", "yt:rock", "yt:fast"} <= got  # plain radio: no style gate, no tempo band


def test_style_without_a_band_is_unchanged(hub, monkeypatch):
    for tid in ("yt:deep1", "yt:deep2", "yt:deep3"):
        hub.db("INSERT OR REPLACE INTO likes(id,value,at) VALUES(?,?,?)", (tid, 1, 0))
    monkeypatch.setattr(hub, "_radio_from", lambda tid: ["yt:fast", "yt:rock"])
    out = hub.style_station("house", "House", "house")
    sid = out["station"]["id"]
    state = json.loads(hub.db("SELECT state FROM stations WHERE id=?", (sid,))[0][0])
    assert "tempo" not in state
    assert {"yt:fast", "yt:rock"} & {t["id"] for t in out["tracks"]}


def test_deep_house_style_station_gets_the_band_and_starts_in_it(hub, monkeypatch):
    for tid in ("yt:deep1", "yt:deep2", "yt:slow"):
        hub.db("INSERT OR REPLACE INTO likes(id,value,at) VALUES(?,?,?)", (tid, 1, 0))
    monkeypatch.setattr(hub, "_radio_from", lambda tid: list(SONGS))
    out = None
    for _ in range(5):
        out = hub.style_station("deep house", "Deep house", "deep house")
        assert out["tracks"][0]["id"] != "yt:slow"  # the first song sets the tempo: never one outside the band
        ids = {t["id"] for t in out["tracks"]}
        assert not ids & (NOT_DEEP | OUT_OF_BAND)
    sid = out["station"]["id"]
    state = json.loads(hub.db("SELECT state FROM stations WHERE id=?", (sid,))[0][0])
    assert state["tempo"] == [118.0, 124.0] and state["style"] == "deep house"


def test_scenes_json_overrides_the_band(hub):
    (hub.HOME / "scenes.json").write_text(json.dumps({"deep house": {"tempo": [120, 126]}, "techno": {"tempo": [128, 134]}}))
    assert hub.scene_band("deep house") == (120.0, 126.0)
    assert hub.scene_band("techno") == (128.0, 134.0)
    (hub.HOME / "scenes.json").write_text("not json")
    assert hub.scene_band("deep house") == (118.0, 124.0)
    assert hub.scene_band("synthwave") is None


def test_scene_station_leads_with_scene_songs_and_tags_scene_artists(hub, monkeypatch):
    monkeypatch.setattr(hub, "ONLINE", True)
    monkeypatch.setattr(hub, "SCENES", {"deep house": {"artists": ["Darren Phillips", "New Scene Artist"],
                                                       "seeds": ["Darren Phillips Velvet Skies"], "tempo": [118, 124]}})
    hub._scene_tracks.clear()

    class FakeYTM:
        def search(self, q, filter=None, limit=5):
            return [{"videoId": "other"}, {"videoId": "deep5"}]
    monkeypatch.setattr(hub, "ytm", lambda: FakeYTM())
    monkeypatch.setattr(hub, "remember_yt", lambda item: hub.track("yt:" + item["videoId"]))
    monkeypatch.setattr(hub, "_radio_from", lambda tid: ["yt:tech", "yt:hiphop", "yt:fast", "yt:deep4"])
    assert hub.scene_tracks("deep house") == ["yt:deep5"]
    assert hub.artist_styles(hub._key("New Scene Artist"))["deep house"] == 1.0
    out = hub.style_station("deep house", "Deep house", "deep house")
    ids = [t["id"] for t in out["tracks"]]
    assert ids[0] == "yt:deep5"
    assert not set(ids) & {"yt:tech", "yt:hiphop", "yt:fast"}


def test_measure_tempo_reads_local_audio_and_keeps_it(hub, monkeypatch):
    (hub.CACHE / "dQw4w9WgXcQ.m4a").write_bytes(b"x")
    hub.db("INSERT INTO tracks(id,title,artist,album,duration_ms,thumb,source,path,updated) VALUES(?,?,?,?,?,?,?,?,?)",
           ("yt:dQw4w9WgXcQ", "Song", "Artist", "", 200000, "", "yt", "", 0))
    seen = {}

    def fake_bpm(src="", start=0.0, data=None, ffmpeg="ffmpeg"):
        seen.update(src=src, start=start)
        return 121.5
    monkeypatch.setattr(hub.tempo, "bpm_of", fake_bpm)
    assert hub.real_measure_tempo("yt:dQw4w9WgXcQ") == 121.5
    assert seen["src"].endswith("dQw4w9WgXcQ.m4a") and seen["start"] == 50.0  # past the intro of a 200 s song
    assert hub.tempo_of("yt:dQw4w9WgXcQ") == 121.5
    assert not hub._tempo_due("yt:dQw4w9WgXcQ")


def test_offline_song_without_audio_is_settled_as_unknown(hub):
    hub.db("DELETE FROM tempo WHERE id='yt:rock'")
    assert hub.real_measure_tempo("yt:rock") is None  # offline, nothing cached: tried, unknown
    assert hub._tempo_settled("yt:rock") and hub.tempo_of("yt:rock") is None
