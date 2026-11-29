#!/usr/bin/env python3
"""Deep House station, end to end (wizard-music#125).

Runs the hub (path in argv[1], default hub/hub.py) against real YouTube Music radio, with ytmusicapi standing in
for the YouTube Music connector, likes six deep house songs so Home shows the Deep house chip, starts that station
the way the chip does (POST /api/station {"query": "Deep house"} -> create_station) and takes the first batch plus
two "more" batches. Every served song's tempo is then measured again from its 30 s Deezer preview with a separate,
plain-Python estimator below (not the hub's tempo.py), and the summary prints how many are in 118-124 BPM and the
biggest step between two songs in a row. Needs network, ffmpeg and `pip install ytmusicapi`.

  python qa/deep-house-station.py [hub/hub.py] [out.json]      (WARM=1 also times a second station start)
"""
import array, importlib.util, json, math, os, subprocess, sys, tempfile, threading, time, urllib.parse, urllib.request

# ---- reference tempo estimator (plain loops, kept apart from the hub's hub/tempo.py on purpose)
SR, HOP = 11025, 64
FPS = SR / HOP


def envelope(raw):
    pcm = array.array("h")
    pcm.frombytes(raw[: len(raw) // 2 * 2])
    if sys.byteorder == "big":
        pcm.byteswap()
    n = len(pcm) // HOP
    energy = [math.log1p(math.sqrt(sum(x * x for x in pcm[i * HOP:(i + 1) * HOP]) / HOP)) for i in range(n)]
    onset = [max(0.0, energy[i] - energy[i - 1]) for i in range(1, n)]
    mean = sum(onset) / max(1, len(onset))
    return [v - mean for v in onset]


def ac_at(env, lag):
    i = int(lag)
    f = lag - i
    n = len(env) - i - 1
    if n <= 0:
        return 0.0
    s = 0.0
    for k in range(n):
        s += env[k] * (env[k + i] * (1 - f) + env[k + i + 1] * f)
    return s / n


def decode(src, af, start=0.0, secs=30.0, data=None):
    cmd = ["ffmpeg", "-v", "error", "-nostdin"] + (["-ss", str(start)] if start else []) + \
        ["-i", "pipe:0" if data is not None else src, "-t", str(secs), "-ac", "1", "-ar", str(SR), "-af", af, "-f", "s16le", "-"]
    return subprocess.run(cmd, input=data, capture_output=True, timeout=60).stdout


def measure(src, start=0.0, data=None):
    envs = []
    for af in ("highpass=f=5000", "lowpass=f=180"):
        e = envelope(decode(src, af, start, data=data))
        if len(e) < FPS * 10:
            return None
        a0 = ac_at(e, 0)
        if a0 <= 0:
            return None
        envs.append((e, a0))

    def score(bpm):
        lag = FPS * 60 / bpm
        prior = math.exp(-0.5 * (math.log2(bpm / 120) / 0.6) ** 2)
        return prior * sum((ac_at(e, lag) + ac_at(e, 2 * lag) + ac_at(e, 4 * lag)) / a0 for e, a0 in envs)

    coarse = [(score(b / 2), b / 2) for b in range(160, 361)]
    coarse.sort(reverse=True)
    top, bpm = coarse[0]
    rival = next((s for s, b in coarse[1:] if abs(b - bpm) > 3), 0.0)
    if top < 0.35 or top < 1.15 * rival:
        return None  # no clear beat (a breakdown, an ambient intro)
    fine = max((score(bpm + d / 10), bpm + d / 10) for d in range(-5, 6))
    return round(fine[1], 1)


class T:
    measure = staticmethod(measure)


hub_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "hub", "hub.py")
out_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(tempfile.gettempdir(), "deep-house-station.json")
home = tempfile.mkdtemp(prefix="wm125-home-")
os.environ.update(WIZARD_MUSIC_HUB_HOME=home, WIZARD_MUSIC_ONLINE="1", WIZARD_MUSIC_LIBRARY=os.path.join(home, "lib"))
os.makedirs(os.environ["WIZARD_MUSIC_LIBRARY"], exist_ok=True)
spec = importlib.util.spec_from_file_location("hub", hub_path)
h = importlib.util.module_from_spec(spec)
sys.modules["hub"] = h
spec.loader.exec_module(h)
h.ONLINE = True
from ytmusicapi import YTMusic
Y = YTMusic()
KEEP = {"videoId", "title", "artists", "album", "duration", "duration_seconds", "length", "thumbnails", "thumbnail", "author"}


class Conn:
    def search(self, q, filter="songs", limit=20):
        return [{k: v for k, v in i.items() if k in KEEP} for i in (Y.search(q, filter=filter, limit=limit) or [])][:limit]

    def get_watch_playlist(self, vid, radio=True, limit=60):
        return {"tracks": [{k: v for k, v in i.items() if k in KEEP} for i in Y.get_watch_playlist(vid, radio=True, limit=limit).get("tracks", [])]}


h._connector = Conn()
for name in ("_info_loop", "_style_loop"):
    threading.Thread(target=getattr(h, name), daemon=True).start()

# The listener's own deep house: songs they liked (what makes the Home "Deep house" chip appear).
MINE = ["Ben Böhmer Rust", "Lane 8 Brightest Lights", "Bob Moses Tearing Me Up", "Lynnic Rise",
        "Yotto The One You Left", "Nora En Pure Pretoria"]
for q in MINE:
    t = h.remember_yt(Conn().search(q, "songs", 1)[0])
    h.db("INSERT OR REPLACE INTO likes(id,value,at) VALUES(?,?,?)", (t["id"], 1, time.time()))
    for n in h.artist_names(t["artist"]):
        h.db("INSERT OR REPLACE INTO artist_styles(key,name,tags,source,at) VALUES(?,?,?,?,?)",
             (h._key(n), n, json.dumps({"deep house": 1.0, "house": 1.0, "melodic house": 0.8}), "seed", 0))
print("collection", [t["title"] for t in h.collection("deep house")], flush=True)
t0 = time.time()
out = h.create_station({"query": "Deep house"})
start_s = time.time() - t0
tracks = out["tracks"]
for _ in range(2):
    t1 = time.time()
    more = h.station_more(out["station"]["id"], 15)
    print("more took", round(time.time() - t1, 1), "s", len(more), flush=True)
    tracks += more
print("start took", round(start_s, 1), "s; served", len(tracks), flush=True)
if os.environ.get("WARM"):
    t2 = time.time(); again = h.create_station({"query": "Deep house"}); print("second start took", round(time.time() - t2, 1), "s", flush=True)
    k = [h.in_band(h.tempo_of(t["id"]), (118, 124)) for t in again["tracks"]]
    print("second station tempos", k, flush=True)


def preview_bpm(t):
    a = h._key(h.artist_names(t["artist"])[0])
    ti = h._key(h._clean_title(t["title"]))
    q = f'{h.artist_names(t["artist"])[0]} {h._clean_title(t["title"])}'
    try:
        d = json.load(urllib.request.urlopen("https://api.deezer.com/search?" + urllib.parse.urlencode({"q": q, "limit": 10}), timeout=10))["data"]
    except Exception:
        d = []
    d = [x for x in d if a in h._key(x["artist"]["name"]) and (h._key(x["title"]).startswith(ti) or ti.startswith(h._key(x["title_short"])))]
    if not d:
        return None, ""
    raw = urllib.request.urlopen(d[0]["preview"], timeout=15).read()
    p = os.path.join(home, "p.mp3")
    open(p, "wb").write(raw)
    try:
        album = json.load(urllib.request.urlopen(f'https://api.deezer.com/album/{d[0]["album"]["id"]}', timeout=10))
        genres = [g["name"] for g in (album.get("genres") or {}).get("data") or []]
    except Exception:
        genres = []
    return T.measure(p), f'{d[0]["artist"]["name"]} - {d[0]["title"]} {genres}'


rows = []
for t in tracks:
    bpm, match = preview_bpm(t)
    hb = h.tempo_of(t["id"]) if hasattr(h, "tempo_of") else None
    rows.append({"id": t["id"], "artist": t["artist"], "title": t["title"], "bpm": bpm, "hub_bpm": hb, "deezer": match,
                 "genre": h.genre_of(t["id"]), "styles": h.track_styles(t)})
    print(f'{bpm if bpm else "  ?  ":>6} hub={hb} | {t["artist"]} - {t["title"]} | deezer: {match}', flush=True)
for key in ("hub_bpm", "bpm"):
    k = [r[key] for r in rows if r[key]]
    print(key, "measured", len(k), "in band", sum(1 for b in k if 118 <= b <= 124), "max jump", max([abs(x - y) for x, y in zip(k, k[1:])] or [0]))
known = [r["bpm"] for r in rows if r["bpm"]]
inband = [b for b in known if 118 <= b <= 124]
jumps = [abs(a - b) for a, b in zip(known, known[1:])]
summary = {"served": len(rows), "measured": len(known), "in_band": len(inband), "max_jump": max(jumps or [0]),
           "jumps_over_4": sum(1 for j in jumps if j > 4), "min": min(known or [0]), "max": max(known or [0]), "start_s": round(start_s, 1)}
print(json.dumps(summary))
json.dump({"summary": summary, "rows": rows}, open(out_path, "w"), indent=1)
os._exit(0)
