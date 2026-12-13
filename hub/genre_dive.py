"""Deeper dive on the "What style is this?" answer (wizard-music issue 153, version 2 of the genre card).

On request only, Music asks the box's Search app (slot `web-search`, declared in wizard.md `uses:`) how people
describe a track or its artist, hands the result snippets to the owner's AI through the Connection Router, and keeps
the answer per track. The AI may only cite pages the search returned, so every source link is a real result.

The fast tag answer is never replaced: the dive is shown under it, and says so when listeners use another name.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path

SEARCH_SLOT = "slot:web-search"
CAP = float(os.environ.get("WIZARD_MUSIC_DIVE_SECONDS", "45"))      # the whole dive, searches and AI together
SEARCH_CAP = float(os.environ.get("WIZARD_MUSIC_DIVE_SEARCH_SECONDS", "15"))
CONNECT_URL = "/wizard-connection-router/"   # the same page the fast answer links to
SEARCH_URL = "/wizard-search/"
LOOKING = "Looking for discussions about this track…"
NOTHING = "No discussions found for this song"
MAX_POINTS = 4
MAX_SOURCES = 3
MAX_RESULTS = 12

SYSTEM = (
    "You read web search results about one song and tell its listener what genre people actually call it. "
    "Use only what the results say; never invent a source, a quote or a genre name nobody uses. "
    "Reply with one JSON object only.")

_hub = None
_running: dict[str, threading.Event] = {}
_lock = threading.Lock()


class Unavailable(Exception):
    """Search or AI is not connected: the answer says what to connect."""


def setup(hub) -> None:
    global _hub
    _hub = hub
    hub.db("CREATE TABLE IF NOT EXISTS genre_dive (id TEXT PRIMARY KEY, answer TEXT, at REAL)")


def search_target() -> str | None:
    """Where the Search app answers for Music (its grant's provider endpoint), else None."""
    url = os.environ.get("WIZARD_MUSIC_SEARCH_URL", "").strip()
    path = os.environ.get("WIZARD_GRANTS_FILE", "").strip()
    if not url and path:
        try:
            grants = json.loads(Path(path).read_text())
            url = str((grants.get("provider_endpoints") or {}).get(SEARCH_SLOT) or "")
        except (OSError, ValueError, AttributeError):
            url = ""
    return url.rstrip("/") if url.startswith(("http://", "https://")) else None


def missing() -> dict | None:
    """What to connect before a dive can run, or None when Search and an AI are both there."""
    if not _hub.ONLINE:  # Music's own Online sources consent covers asking the web about a song too
        return {"what": "online", "label": "Turn on Online sources in Music to search the web", "url": ""}
    if not search_target():
        return {"what": "search", "label": "Connect the Search app to dive deeper", "url": SEARCH_URL}
    if not _hub.router_target():
        return {"what": "ai", "label": "Connect an AI in Connection Router to dive deeper", "url": CONNECT_URL}
    return None


def queries(t: dict) -> list[str]:
    """Artist + title + genre, and artist + genre/style (the uploader's bracket notes stay out of the title)."""
    artist = (_hub.artist_names(t.get("artist") or "") or [t.get("artist") or ""])[0].strip()
    title = re.sub(r"\s*[\(\[][^\)\]]*[\)\]]", "", t.get("title") or "").strip() or (t.get("title") or "").strip()
    out = []
    if title:
        out.append(f"{artist} {title} genre".strip())
    if artist:
        out.append(f"{artist} genre style")
    return [q[:300] for q in out]


def web(q: str) -> list[dict]:
    base = search_target()
    if not base:
        raise Unavailable("search")
    req = urllib.request.Request(f"{base}/api/web?{urllib.parse.urlencode({'q': q})}",
                                 headers={"Accept": "application/json", "X-Wizard-App": "wizard-music"})
    with _hub.online_urlopen(req, timeout=SEARCH_CAP) as res:
        body = json.loads(res.read(2_000_000))
    rows = []
    for x in body.get("results") or []:
        url = str((x or {}).get("url") or "")
        if url.startswith(("http://", "https://")):
            rows.append({"title": str(x.get("title") or url)[:200], "url": url, "snippet": str(x.get("snippet") or "")[:500]})
    return rows


def gather(t: dict) -> list[dict]:
    """Both searches at once, results merged in order, duplicates dropped; a failed or slow search just adds nothing."""
    qs = queries(t)
    pool = ThreadPoolExecutor(max_workers=max(1, len(qs)))
    futures = [pool.submit(web, q) for q in qs]
    wait(futures, timeout=SEARCH_CAP + 1)
    pool.shutdown(wait=False, cancel_futures=True)
    rows, seen, failed = [], set(), 0
    for f in futures:
        try:
            got = f.result(timeout=0) if f.done() else []
        except Exception:  # noqa: BLE001 - one search down is not the end of the dive
            failed += 1
            got = []
        for r in got:
            if r["url"] not in seen:
                seen.add(r["url"])
                rows.append(r)
    if failed == len(futures) and futures:
        raise RuntimeError("search failed")
    return rows[:MAX_RESULTS]


def prompt(t: dict, tag_genre: str, rows: list[dict]) -> str:
    lines = [f"Song: {t.get('artist') or 'unknown artist'} - {t.get('title') or 'untitled'}"]
    if t.get("album"):
        lines.append(f"Album: {t['album']}")
    lines.append(f"Genre from its tags: {tag_genre or 'unknown'}")
    lines.append("Search results (number, title, address, snippet):")
    for i, r in enumerate(rows, 1):
        lines.append(f"[{i}] {r['title']} | {r['url']} | {r['snippet']}")
    lines.append(
        'Answer as {"found": true or false, "genre": "the name listeners mostly use", '
        '"points": ["2 to 4 short points on what people say about its sound or style"], '
        '"sources": [numbers of the results you used, best first, at most 3]}. '
        "found is false when the results do not discuss this song or artist at all.")
    return "\n".join(lines)


def _note(tag_genre: str, genre: str) -> str:
    if not tag_genre or not genre:
        return ""
    tag, heard = tag_genre.strip().lower(), genre.strip().lower()
    if tag == heard:
        return f"Listeners agree with the tags: {heard}."
    return f"Tags say {tag}; listeners mostly call it {heard}."


def run(t: dict, tag_genre: str, deadline: float) -> dict:
    rows = gather(t)
    if not rows:
        return {"state": "none", "message": NOTHING}
    left = deadline - time.time()
    if left < 3:
        raise TimeoutError("no time left for the AI")
    answer = _hub.ask_model(SYSTEM, prompt(t, tag_genre, rows), 900, timeout=left)
    picked = []
    for n in answer.get("sources") or []:
        try:
            i = int(n) - 1
        except (TypeError, ValueError):
            continue
        if 0 <= i < len(rows) and rows[i] not in picked:
            picked.append(rows[i])
    points = [str(p).strip()[:240] for p in (answer.get("points") or []) if str(p).strip()][:MAX_POINTS]
    genre = str(answer.get("genre") or "").strip()[:80]
    if not answer.get("found") or not picked or not points or not genre:
        return {"state": "none", "message": NOTHING}
    return {"state": "ok", "genre": genre, "tagGenre": tag_genre, "differs": genre.lower() != (tag_genre or "").lower(),
            "note": _note(tag_genre, genre), "discussion": points,
            "sources": [{"title": r["title"], "url": r["url"]} for r in picked[:MAX_SOURCES]]}


def cached(tid: str) -> dict | None:
    rows = _hub.db("SELECT answer, at FROM genre_dive WHERE id=?", (tid,))
    if not rows:
        return None
    try:
        value = json.loads(rows[0][0])
    except ValueError:
        return None
    return {**value, "cached": True, "at": rows[0][1]}


def dive(t: dict, tag_genre: str = "", refresh: bool = False, peek: bool = False) -> dict:
    """The deeper answer for one track: cached, run now (at most CAP seconds), or what to connect first.

    peek: only the cached answer or whether a dive could run (the card asks this when it opens; never searches)."""
    tid = t["id"]
    if not refresh and (hit := cached(tid)):
        return hit
    need = missing()
    if need:
        return {"state": "unavailable", "connect": need, "message": need["label"]}
    if peek:
        return {"state": "ready", "message": "", "progress": LOOKING}
    with _lock:
        mine = tid not in _running
        ev = _running.setdefault(tid, threading.Event())
    if not mine:  # the same dive is already running (a double tap, the agent and the page at once): share it
        ev.wait(CAP + 5)
        return cached(tid) or {"state": "error", "message": "The deeper dive took too long. Try again."}
    try:
        try:
            out = run(t, tag_genre, time.time() + CAP)
        except _hub.CurateUnavailable as exc:
            if str(exc) == "no AI connection":
                need = {"what": "ai", "label": "Connect an AI in Connection Router to dive deeper", "url": CONNECT_URL}
                return {"state": "unavailable", "connect": need, "message": need["label"]}
            return {"state": "error", "message": "The AI didn't answer in time. Try again."}
        except Exception:  # noqa: BLE001 - search down, timeout: a plain error with Retry
            return {"state": "error", "message": "The deeper dive didn't finish. Try again."}
        if out["state"] in ("ok", "none"):  # nothing found is kept too: a second tap is instant, Retry asks again
            _hub.db("INSERT OR REPLACE INTO genre_dive(id, answer, at) VALUES(?,?,?)", (tid, json.dumps(out), time.time()))
        return {**out, "cached": False}
    finally:
        with _lock:
            _running.pop(tid, None)
        ev.set()
