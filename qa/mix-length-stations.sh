#!/bin/bash
# wizard-music#147 proof: songs lead to songs, mixes lead to mixes. A real hub (offline, a tagged library of 40
# three-minute songs and 8 45-minute mixes) behind the real app server. Starts a station through the app the way a
# row tap or More like this does, refills it to 30 tracks after the seed, and counts mixes / single songs.
# usage: qa/mix-length-stations.sh [hub port] [app port]   (needs ffmpeg, python3 with tinytag, node)
set -euo pipefail
HUB_PORT=${1:-9481}; APP_PORT=${2:-9482}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
D=$(mktemp -d "${TMPDIR:-/tmp}/wm147.XXXXXX"); mkdir -p "$D/lib" "$D/home"
FF=${FFMPEG:-ffmpeg}; PY=${PYTHON:-python3}
"$FF" -loglevel error -f lavfi -i "sine=frequency=220:duration=180" -ac 1 -ar 8000 -b:a 8k "$D/song.mp3"
"$FF" -loglevel error -f lavfi -i "sine=frequency=330:duration=2700" -ac 1 -ar 8000 -b:a 8k "$D/mix.mp3"
for i in $(seq 1 40); do
  "$FF" -loglevel error -i "$D/song.mp3" -c copy -metadata title="Song $i" -metadata artist="Artist $((i%13))" "$D/lib/s$i.mp3"
done
for i in $(seq 1 8); do
  "$FF" -loglevel error -i "$D/mix.mp3" -c copy -metadata title="Long Mix $i" -metadata artist="DJ $i" "$D/lib/m$i.mp3"
done
WIZARD_MUSIC_HUB_PORT=$HUB_PORT WIZARD_MUSIC_HUB_TOKEN=x WIZARD_MUSIC_HUB_HOME="$D/home" WIZARD_MUSIC_LIBRARY="$D/lib" \
  WIZARD_MUSIC_FFMPEG="$FF" "$PY" "$ROOT/hub/hub.py" > "$D/hub.log" 2>&1 & HUB=$!
WIZARD_MUSIC_HUB_ORIGIN=http://127.0.0.1:$HUB_PORT WIZARD_MUSIC_HUB_TOKEN=x WIZARD_MUSIC_APP_PORT=$APP_PORT \
  WIZARD_SWITCHES_DIR="$D/home" node "$ROOT/server/index.mjs" > "$D/app.log" 2>&1 & APP=$!
trap 'kill $HUB $APP 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$APP_PORT/wizard-music/api/home" >/dev/null 2>&1 && break; sleep 1; done
"$PY" - "$APP_PORT" <<'EOF'
import json, sys, urllib.request
base = f"http://127.0.0.1:{sys.argv[1]}/wizard-music"
MIX = 30 * 60 * 1000
def call(path, body=None):
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(), method="GET" if body is None else "POST",
                                 headers={"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{sys.argv[1]}"})
    return json.load(urllib.request.urlopen(req, timeout=120))
lib = call("/api/home")["library"]
def station(seed):
    st = call("/api/station", {"trackId": seed["id"]})
    served = list(st["tracks"])
    for _ in range(10):
        if len(served) >= 31:
            break
        got = call(st["station"]["more"].replace("/wizard-music", "", 1) + "?n=10")
        got = got.get("tracks", got) if isinstance(got, dict) else got
        if not got:
            break
        served += got
    return served
songs = [t for t in lib if t["durationMs"] < MIX]; mixes = [t for t in lib if t["durationMs"] >= MIX]
print(f"library: {len(songs)} songs, {len(mixes)} mixes")
a = station(next(t for t in songs if t["title"] == "Song 3"))
after = a[1:31]
print(f"song seed: seed first {a[0]['title'] == 'Song 3'}; {len(after)} served after it, {sum(t['durationMs'] >= MIX for t in after)} mixes")
b = station(next(t for t in mixes if t["title"] == "Long Mix 1"))
after_b = b[1:31]
print(f"mix seed: seed first {b[0]['title'] == 'Long Mix 1'}; {len(after_b)} served after it, {sum(t['durationMs'] < MIX for t in after_b)} single songs")
ok = a[0]["title"] == "Song 3" and len(after) == 30 and not any(t["durationMs"] >= MIX for t in after) \
    and b[0]["title"] == "Long Mix 1" and after_b and all(t["durationMs"] >= MIX for t in after_b)
print("PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
EOF
