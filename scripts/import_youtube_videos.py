#!/usr/bin/env python3
"""
import_youtube_videos.py

Ingest "revco <date> game N" videos from a public YouTube channel and attach them
to the matching Setpoint session as session_media rows (media_type='youtube').

Matching rules:
  - Title must contain the keyword "revco" (case-insensitive).
  - A MM/DD or MM-DD date (with optional year) is extracted from the title.
  - Year defaults to the video's publishedAt year when not present in the title.
  - Game number is extracted from "game N" / "g N" / "gN" patterns; optional.

Idempotency:
  - Sessions that already have at least one youtube media row are skipped entirely
    (append protection — honors the "leave it if videos exist" rule).

Usage (from backend directory so imports + env load correctly):
    cd backend && python ../scripts/import_youtube_videos.py --handle jennydoci4132
    cd backend && python ../scripts/import_youtube_videos.py --handle jennydoci4132 --apply

Env vars required (loaded from backend/.env):
    YOUTUBE_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY
"""

import argparse
import os
import re
import sys
from datetime import date, datetime

import requests
from dotenv import load_dotenv

# Resolve backend/ relative to this script so we can import database.py
_BACKEND = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "backend"))
if _BACKEND not in sys.path:
    sys.path.insert(0, _BACKEND)

load_dotenv(os.path.join(_BACKEND, ".env"))

from database import get_supabase  # noqa: E402


YOUTUBE_API_BASE = "https://www.googleapis.com/youtube/v3"


def resolve_uploads_playlist(handle: str, api_key: str) -> str:
    """
    Resolve a channel handle (e.g. 'jennydoci4132') to its uploads playlist ID.
    Raises if the channel cannot be found.
    """
    resp = requests.get(
        f"{YOUTUBE_API_BASE}/channels",
        params={"forHandle": handle, "part": "contentDetails", "key": api_key},
        timeout=10,
    )
    resp.raise_for_status()
    data = resp.json()
    items = data.get("items", [])
    if not items:
        raise RuntimeError(f"No channel found for handle @{handle}")
    return items[0]["contentDetails"]["relatedPlaylists"]["uploads"]


def iter_playlist_videos(playlist_id: str, api_key: str):
    """
    Yield every video in the given uploads playlist.
    Each yielded dict has: video_id, title, published_at (datetime).
    """
    page_token = None
    while True:
        params = {
            "playlistId": playlist_id,
            "part": "snippet",
            "maxResults": 50,
            "key": api_key,
        }
        if page_token:
            params["pageToken"] = page_token
        resp = requests.get(f"{YOUTUBE_API_BASE}/playlistItems", params=params, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        for item in data.get("items", []):
            snippet = item["snippet"]
            yield {
                "video_id": snippet["resourceId"]["videoId"],
                "title": snippet["title"],
                "published_at": datetime.fromisoformat(snippet["publishedAt"].replace("Z", "+00:00")),
            }
        page_token = data.get("nextPageToken")
        if not page_token:
            return


# ── Title parsing ────────────────────────────────────────────────────────────

# Matches dates like 11/7, 11/7/26, 11/7/2026, 11-7, 11-7-26, etc.
_DATE_RE = re.compile(r"(?P<month>\d{1,2})[/\-](?P<day>\d{1,2})(?:[/\-](?P<year>\d{2,4}))?")
_GAME_RE = re.compile(r"\bg(?:ame)?\s*(?P<num>\d+)\b", re.IGNORECASE)
_REVCO_RE = re.compile(r"\brevco\b", re.IGNORECASE)


def parse_title(title: str, published_year: int) -> dict | None:
    """
    Pull date + optional game number from a title. Returns None if no date found
    or the title does not contain 'revco'.
    """
    if not _REVCO_RE.search(title):
        return None

    dmatch = _DATE_RE.search(title)
    if not dmatch:
        return None

    month = int(dmatch["month"])
    day = int(dmatch["day"])
    year_raw = dmatch["year"]
    if year_raw:
        year = int(year_raw)
        if year < 100:  # 2-digit year, assume 2000s
            year += 2000
    else:
        year = published_year

    try:
        parsed_date = date(year, month, day)
    except ValueError:
        return None  # Invalid date combo

    gmatch = _GAME_RE.search(title)
    game_number = int(gmatch["num"]) if gmatch else None

    return {"date": parsed_date, "game_number": game_number}


# ── DB helpers ───────────────────────────────────────────────────────────────

def load_sessions_by_date(sb) -> dict:
    """Return {date_iso_string: session_id} for all sessions."""
    rows = sb.table("sessions").select("id, date").execute().data
    return {r["date"]: r["id"] for r in rows}


def session_has_youtube_media(session_id: str, sb) -> bool:
    """True if any session_media row with media_type='youtube' exists for this session."""
    rows = sb.table("session_media") \
        .select("id") \
        .eq("session_id", session_id) \
        .eq("media_type", "youtube") \
        .limit(1) \
        .execute().data
    return bool(rows)


def insert_youtube_media(session_id: str, video_url: str, caption: str, sb) -> None:
    """Insert a session_media row for a youtube video."""
    sb.table("session_media").insert({
        "session_id": session_id,
        "url": video_url,
        "caption": caption,
        "media_type": "youtube",
        "is_featured": False,
    }).execute()


# ── Main ─────────────────────────────────────────────────────────────────────

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--handle", required=True, help="YouTube channel handle without the @ (e.g. jennydoci4132)")
    parser.add_argument("--apply", action="store_true", help="Insert rows into session_media (default: dry run)")
    args = parser.parse_args()

    api_key = os.getenv("YOUTUBE_API_KEY")
    if not api_key:
        print("ERROR: YOUTUBE_API_KEY not set in backend/.env")
        sys.exit(1)

    sb = get_supabase()

    print(f"Resolving channel for @{args.handle}...")
    uploads = resolve_uploads_playlist(args.handle, api_key)
    print(f"  uploads playlist: {uploads}\n")

    print("Loading Setpoint sessions...")
    sessions_by_date = load_sessions_by_date(sb)
    print(f"  {len(sessions_by_date)} session(s) in DB\n")

    print("Walking channel videos...")
    revco_videos = []
    for v in iter_playlist_videos(uploads, api_key):
        parsed = parse_title(v["title"], v["published_at"].year)
        if not parsed:
            continue
        revco_videos.append({**v, **parsed})
    print(f"  {len(revco_videos)} revco video(s) matched\n")

    # Group by session date so we can apply the "skip whole session if any yt media exists" rule once
    by_date: dict = {}
    for v in revco_videos:
        by_date.setdefault(v["date"].isoformat(), []).append(v)

    print(f"Mode: {'APPLY (will insert rows)' if args.apply else 'DRY RUN (read-only)'}\n")

    inserted = 0
    skipped_no_session = 0
    skipped_existing_media = 0

    for iso_date in sorted(by_date.keys()):
        videos = by_date[iso_date]
        session_id = sessions_by_date.get(iso_date)
        if not session_id:
            print(f"── {iso_date}  NO MATCHING SESSION  ({len(videos)} video(s) will be skipped)")
            skipped_no_session += len(videos)
            continue

        if session_has_youtube_media(session_id, sb):
            print(f"── {iso_date}  session={session_id[:8]}…  already has youtube media — skipping {len(videos)} video(s)")
            skipped_existing_media += len(videos)
            continue

        print(f"── {iso_date}  session={session_id[:8]}…  {len(videos)} video(s)")
        # Sort videos by game number (nulls last) so insertion order is stable
        videos.sort(key=lambda v: (v["game_number"] is None, v["game_number"] or 0))
        for v in videos:
            url = f"https://www.youtube.com/watch?v={v['video_id']}"
            caption = f"Game {v['game_number']}" if v["game_number"] else v["title"]
            print(f"     • {caption}  →  {url}")
            if args.apply:
                insert_youtube_media(session_id, url, caption, sb)
                inserted += 1
        print()

    print(f"\nSummary:")
    print(f"  Revco videos found:      {len(revco_videos)}")
    print(f"  Skipped (no session):    {skipped_no_session}")
    print(f"  Skipped (existing media):{skipped_existing_media}")
    if args.apply:
        print(f"  Inserted:                {inserted}")
    else:
        print(f"  Would insert:            {len(revco_videos) - skipped_no_session - skipped_existing_media}")
        print(f"\nRe-run with --apply to commit the changes.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(1)
