#!/usr/bin/env python3
"""
fix_place_ranking.py

Backfill script: recompute `place` for every completed round-robin session using
competition ranking (1, 2, 2, 4, 5...) instead of dense ranking (1, 2, 2, 3, 4...).

Before this fix, 5 players tied for 2nd would produce places [1, 2, 2, 2, 2, 2, 3, 4]
which wrongly gave two more people 3rd and 4th place medals. The correct output is
[1, 2, 2, 2, 2, 2, 7, 8] — no further medals when a tie absorbs the podium.

Behavior:
  - Dry run by default: prints each diff, no writes.
  - Pass --apply to update `session_standings.place` and `game_results.place`.
  - Only touches completed sessions that have `round_games` (round-robin format).
  - Pool+playoff sessions are skipped — they don't write to session_standings.

Usage (from the backend directory so imports resolve):
    cd backend && python ../scripts/fix_place_ranking.py            # dry run
    cd backend && python ../scripts/fix_place_ranking.py --apply    # live
"""

import argparse
import os
import sys

# Allow running from any cwd — add the backend/ directory next to this file to sys.path.
_BACKEND = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "backend"))
if _BACKEND not in sys.path:
    sys.path.insert(0, _BACKEND)

from database import get_supabase                 # noqa: E402
from standings_helper import compute_live_standings  # noqa: E402


def rebuild_places_for_session(session_id: str, sb) -> list:
    """
    Recompute places for one session using the fixed helper and return the list of
    (player_id, correct_place) tuples. Returns [] if the session has no scored games.
    """
    standings = compute_live_standings(session_id, sb)
    if not standings:
        return []
    return [(s["id"], s["place"]) for s in standings]


def fetch_stored_places(session_id: str, sb) -> dict:
    """Return {player_id: stored_place} from session_standings for one session."""
    rows = sb.table("session_standings") \
        .select("player_id, place") \
        .eq("session_id", session_id) \
        .execute().data
    return {r["player_id"]: r["place"] for r in rows}


def apply_fix_for_session(session_id: str, correct: list, stored: dict, sb) -> None:
    """
    Update session_standings.place and game_results.place rows that differ.
    Done as individual per-player updates since .update() targets rows, not sets.
    """
    for player_id, new_place in correct:
        if stored.get(player_id) == new_place:
            continue
        sb.table("session_standings") \
            .update({"place": new_place}) \
            .eq("session_id", session_id) \
            .eq("player_id", player_id) \
            .execute()
        sb.table("game_results") \
            .update({"place": new_place}) \
            .eq("session_id", session_id) \
            .eq("player_id", player_id) \
            .execute()


def format_diff(correct: list, stored: dict) -> str:
    """Build a human-readable diff line for one session."""
    changed = [
        (pid, stored.get(pid), new)
        for pid, new in correct
        if stored.get(pid) != new
    ]
    if not changed:
        return "  (no changes)"
    parts = [f"{pid[:8]}…: {old} → {new}" for pid, old, new in changed]
    return "  " + "\n  ".join(parts)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="Write changes to the DB.")
    args = parser.parse_args()

    sb = get_supabase()

    # Only completed sessions — in-progress sessions will be re-ranked on next activity.
    sessions = sb.table("sessions") \
        .select("id, date, status, tournament_series(name, competition_type_id)") \
        .eq("status", "completed") \
        .order("date") \
        .execute().data

    # Filter to round-robin sessions only (pool+playoff has separate finalization)
    rr_sessions = []
    for s in sessions:
        series = s.get("tournament_series") or {}
        ct = series.get("competition_type_id")
        if not ct or ct == "round_robin":
            rr_sessions.append(s)

    print(f"Scanning {len(rr_sessions)} completed round-robin session(s)...")
    print(f"Mode: {'APPLY (will update DB)' if args.apply else 'DRY RUN (read-only)'}\n")

    total_changed_sessions = 0
    total_changed_rows = 0

    for s in rr_sessions:
        correct = rebuild_places_for_session(s["id"], sb)
        if not correct:
            continue

        stored = fetch_stored_places(s["id"], sb)
        changed = [(pid, stored.get(pid), new) for pid, new in correct if stored.get(pid) != new]

        if not changed:
            continue

        total_changed_sessions += 1
        total_changed_rows += len(changed)

        series_name = (s.get("tournament_series") or {}).get("name") or "(no series)"
        print(f"── {s['date']}  {series_name}  session_id={s['id']}")
        print(format_diff(correct, stored))

        if args.apply:
            apply_fix_for_session(s["id"], correct, stored, sb)
            print(f"  ✓ applied {len(changed)} update(s)\n")
        else:
            print()

    print(f"\nDone. Sessions needing updates: {total_changed_sessions}. Rows to update: {total_changed_rows}.")
    if not args.apply and total_changed_sessions:
        print("Re-run with --apply to commit the changes.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(1)
