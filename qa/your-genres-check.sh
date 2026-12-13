#!/usr/bin/env bash
# Your genres (wizard-music#154) end to end, without the internet: a library of tagged MP3s (title, artist, genre),
# the real hub and the real app server, every song liked. Checks the switch-off path, the chip counts against
# /api/liked, a sub-style family, a genre page, a "Not <genre>" fix surviving a re-tag and a hub restart, unlike,
# and the MCP tools. Usage: bash qa/your-genres-check.sh   (needs ffmpeg on PATH or FFMPEG=..., python with tinytag)
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PY=${PYTHON:-python3}
FF=${FFMPEG:-ffmpeg}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/your-genres-154.XXXX")
HUB_PORT=${HUB_PORT:-15254}; APP_PORT=${APP_PORT:-15255}
mkdir -p "$WORK/lib" "$WORK/sw"
i=0
while IFS='|' read -r t a g; do
  i=$((i+1)); "$FF" -loglevel error -y -f lavfi -i "sine=frequency=$((200+i*30)):duration=5" -metadata title="$t" -metadata artist="$a" -metadata genre="$g" "$WORK/lib/$(printf %02d $i).mp3"
done <<'EOF'
Velvet Skies|Darren Phillips|Deep House
Brightest Lights|Lane 8|Organic House
Nightcall|Kavinsky|Synthwave
Turbo Killer|Carpenter Brut|Darksynth
Crocketts Theme|Jan Hammer|Outrun
Kiara|Bonobo|Downtempo
Take Five|Dave Brubeck|Jazz
Untitled Demo|Nobody Known|
EOF
pids=()
cleanup() { kill "${pids[@]}" 2>/dev/null || true; }
trap cleanup EXIT
start_hub() {
  WIZARD_MUSIC_HUB_PORT=$HUB_PORT WIZARD_MUSIC_HUB_TOKEN=x WIZARD_MUSIC_HUB_HOME="$WORK/home" WIZARD_MUSIC_LIBRARY="$WORK/lib" \
    "$PY" "$ROOT/hub/hub.py" >> "$WORK/hub.log" 2>&1 & pids+=($!)
  for _ in $(seq 50); do curl -fsS "http://127.0.0.1:$HUB_PORT/health" >/dev/null 2>&1 && return; sleep 0.2; done; echo "hub did not start"; exit 1
}
start_hub
[ -d "$ROOT/dist" ] || (cd "$ROOT" && npm run -s build >/dev/null)
WIZARD_MUSIC_APP_PORT=$APP_PORT WIZARD_MUSIC_HUB_ORIGIN=http://127.0.0.1:$HUB_PORT WIZARD_MUSIC_HUB_TOKEN=x WIZARD_SWITCHES_DIR="$WORK/sw" \
  node "$ROOT/server/index.mjs" > "$WORK/app.log" 2>&1 & pids+=($!)
for _ in $(seq 50); do curl -fsS "http://127.0.0.1:$APP_PORT/health" >/dev/null 2>&1 && break; sleep 0.2; done
export APP="http://127.0.0.1:$APP_PORT" WORK HUB_PORT
"$PY" - <<'EOF'
import json, os, urllib.request, urllib.error
APP = os.environ['APP'] + '/wizard-music'
H = {'Origin': os.environ['APP'], 'Content-Type': 'application/json'}
def call(path, body=None):
    req = urllib.request.Request(APP + path, data=json.dumps(body).encode() if body is not None else None, headers=H)
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.load(r)
    except urllib.error.HTTPError as e: return e.code, json.load(e)
def mcp(name, args):
    req = urllib.request.Request(os.environ['APP'] + '/mcp', data=json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call' if name else 'tools/list', 'params': {'name': name, 'arguments': args}}).encode(), headers={'Content-Type': 'application/json'})
    return json.load(urllib.request.urlopen(req))['result']
switch = lambda on: open(os.path.join(os.environ['WORK'], 'sw', 'switches.json'), 'w').write(json.dumps({'liked-genres': on}))
songs = {t['title']: t['id'] for t in call('/api/home')[1]['library']}
for tid in songs.values(): assert call('/api/feedback', {'id': tid, 'action': 'like'})[0] == 200
switch(False)
assert call('/api/liked/genres') == (404, {'error': 'switched_off'}), 'switch off must answer 404'
assert 'liked_genres' not in json.dumps(mcp(None, {})), 'tools hidden while off'
print('ok switch off: 404 and no tools')
switch(True)
status, g = call('/api/liked/genres'); assert status == 200, g
chips = {c['genre']: c for c in g['genres']}
liked = len(call('/api/liked')[1]['tracks'])
assert g['total'] == liked == 8 and g['tagged'] + g['untagged'] == liked, g
assert g['genres'][-1]['genre'] == 'untagged' and chips['untagged']['count'] == 1
assert chips['synthwave']['count'] == 3 and {s['genre'] for s in chips['synthwave']['subs']} == {'darksynth', 'outrun'}
assert chips['deep house']['count'] == 2 and [s['genre'] for s in chips['deep house']['subs']] == ['organic house'], chips
print('ok chips:', ', '.join(f"{c['label']} {c['count']}" for c in g['genres']), f'| total {liked} = /api/liked')
page = call('/api/liked/genre?name=synthwave&sub=darksynth')[1]
assert [t['title'] for t in page['tracks']] == ['Turbo Killer'], page
assert call('/api/liked/genre-fix', {'id': songs['Nightcall'], 'genre': 'synthwave', 'how': 'not'})[0] == 200
assert call('/api/liked/genre-fix', {'id': songs['Kiara'], 'genre': 'trip hop', 'how': 'add'})[0] == 200
assert 'Nightcall' not in [t['title'] for t in call('/api/liked/genre?name=synthwave')[1]['tracks']]
print('ok fix: Nightcall is not synthwave')
EOF
kill "${pids[0]}"; wait "${pids[0]}" 2>/dev/null || true; pids=("${pids[@]:1}")
start_hub   # a hub restart (and a fresh library scan = re-tag)
"$PY" - <<'EOF'
import json, os, urllib.request
APP = os.environ['APP'] + '/wizard-music'
get = lambda p: json.load(urllib.request.urlopen(urllib.request.Request(APP + p, headers={'Origin': os.environ['APP']})))
assert 'Nightcall' not in [t['title'] for t in get('/api/liked/genre?name=synthwave')['tracks']], 'fix lost on restart'
assert 'Kiara' in [t['title'] for t in get('/api/liked/genre?name=trip+hop')['tracks']]
print('ok fix survives a hub restart')
songs = {t['title']: t['id'] for t in get('/api/liked')['tracks']}
req = urllib.request.Request(APP + '/api/feedback', data=json.dumps({'id': songs['Take Five'], 'action': 'unlike'}).encode(), headers={'Origin': os.environ['APP'], 'Content-Type': 'application/json'})
urllib.request.urlopen(req).read()
assert 'jazz' not in [c['genre'] for c in get('/api/liked/genres')['genres']], 'unlike must leave its genre'
print('ok unlike removes it from Jazz')
body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'liked_by_genre', 'arguments': {'genre': 'deep house'}}}).encode()
r = json.load(urllib.request.urlopen(urllib.request.Request(os.environ['APP'] + '/mcp', data=body, headers={'Content-Type': 'application/json'})))['result']
d = json.loads(r['content'][0]['text'])
assert d['count'] == 2 and d['tracks'] == get('/api/liked/genre?name=deep+house')['tracks'] and d['open'] == '/wizard-music/?liked-genre=deep+house'
print('ok MCP liked_by_genre = the screen, open', d['open'])
EOF
echo PASS
