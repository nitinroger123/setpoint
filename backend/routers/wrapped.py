"""
Setpoint Wrapped — year-end recap endpoint for a single player.

Scope: revco (round-robin) sessions in a calendar year. Aggregates sessions played,
gold medals, podium finishes, best teammate, top nemesis, and a win-rate percentile
versus every other player who played at least one revco session that year.
Also returns photo and video media attached to any session where the player
finished on the podium so the UI can sprinkle multimedia into the recap.
"""

from collections import defaultdict
from fastapi import APIRouter, HTTPException

from database import get_supabase, fetch_all

router = APIRouter()


# Minimum head-to-head games required to surface a teammate or nemesis in the recap.
# Matches the thresholds used elsewhere on the player profile so numbers feel consistent.
MIN_GAMES_TEAMMATE = 4
MIN_GAMES_NEMESIS = 3
PODIUM_CUTOFF = 4


def _year_bounds(year: int) -> tuple[str, str]:
    """Return ISO date strings for the first and last day of the given year."""
    return f"{year}-01-01", f"{year}-12-31"


def _is_revco_session(session_row: dict) -> bool:
    """
    A session counts as 'revco' (round-robin) if its series' competition_type_id
    is 'round_robin' or missing (legacy sessions default to round-robin).
    """
    series = session_row.get("tournament_series") or {}
    ct = series.get("competition_type_id")
    return not ct or ct == "round_robin"


def _load_revco_sessions(year: int, sb) -> list:
    """Return all completed revco sessions within the given calendar year."""
    start, end = _year_bounds(year)
    rows = sb.table("sessions") \
        .select("id, date, status, tournament_series(name, competition_type_id)") \
        .eq("status", "completed") \
        .gte("date", start) \
        .lte("date", end) \
        .order("date") \
        .execute().data
    return [s for s in rows if _is_revco_session(s)]


def _compute_player_year_stats(session_ids: list, sb) -> dict:
    """
    For every player who played at least one of these sessions, return:
        { player_id: {sessions_played, total_wins, total_games, win_rate} }
    total_games assumes 8 games per session (revco format constant).
    """
    rows = fetch_all(
        sb.table("session_standings")
        .select("player_id, total_wins")
        .in_("session_id", session_ids)
    )

    stats: dict = defaultdict(lambda: {"sessions_played": 0, "total_wins": 0})
    for r in rows:
        stats[r["player_id"]]["sessions_played"] += 1
        stats[r["player_id"]]["total_wins"] += r["total_wins"] or 0

    for pid, s in stats.items():
        games = s["sessions_played"] * 8
        s["total_games"] = games
        s["win_rate"] = round(s["total_wins"] / games * 100, 1) if games else 0.0

    return stats


def _percentile(target_value: float, all_values: list) -> int:
    """
    Return the percentile of target_value against all_values (0-100 integer).
    Defined as: percentage of other players strictly below target_value.
    """
    if not all_values:
        return 0
    others_below = sum(1 for v in all_values if v < target_value)
    return round(others_below / len(all_values) * 100)


def _compute_best_teammate(player_id: str, session_ids: list, sb) -> dict | None:
    """
    Return the player's top teammate (highest win%) across the given sessions,
    or None if nobody qualifies with MIN_GAMES_TEAMMATE games together.
    """
    my_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )
    if not my_assignments:
        return None

    all_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team, player_id, players(name)")
        .in_("session_id", session_ids)
    )
    my_games = fetch_all(
        sb.table("game_results")
        .select("session_id, round_number, point_diff")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )

    round_results: dict = {}
    for g in my_games:
        key = (g["session_id"], g["round_number"])
        if key not in round_results:
            round_results[key] = {"wins": 0, "games": 0}
        round_results[key]["games"] += 1
        if (g["point_diff"] or 0) > 0:
            round_results[key]["wins"] += 1

    team_members: dict = defaultdict(list)
    player_names: dict = {}
    for a in all_assignments:
        team_members[(a["session_id"], a["round_number"], a["team"])].append(a["player_id"])
        if a.get("players"):
            player_names[a["player_id"]] = a["players"]["name"]

    teammate_stats: dict = {}
    for a in my_assignments:
        team_key = (a["session_id"], a["round_number"], a["team"])
        round_key = (a["session_id"], a["round_number"])
        r = round_results.get(round_key, {"wins": 0, "games": 0})
        for tid in team_members.get(team_key, []):
            if tid == player_id:
                continue
            if tid not in teammate_stats:
                teammate_stats[tid] = {"id": tid, "name": player_names.get(tid, "Unknown"), "games": 0, "wins": 0}
            teammate_stats[tid]["games"] += r["games"]
            teammate_stats[tid]["wins"] += r["wins"]

    qualified = [v for v in teammate_stats.values() if v["games"] >= MIN_GAMES_TEAMMATE]
    if not qualified:
        return None
    for s in qualified:
        s["win_pct"] = round(s["wins"] / s["games"] * 100, 1)
    return max(qualified, key=lambda x: (x["win_pct"], x["wins"]))


def _compute_top_nemesis(player_id: str, session_ids: list, sb) -> dict | None:
    """
    Return the player's toughest opponent (lowest win%) across the given sessions,
    or None if nobody qualifies with MIN_GAMES_NEMESIS games against.
    Mirrors the round-robin path of /api/players/:id/nemesis.
    """
    my_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )
    if not my_assignments:
        return None

    all_round_games = fetch_all(
        sb.table("round_games")
        .select("session_id, round_number, team_a, team_b, score_a, score_b")
        .in_("session_id", session_ids)
    )
    all_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team, player_id, players(name)")
        .in_("session_id", session_ids)
    )

    team_members: dict = defaultdict(list)
    player_names: dict = {}
    for a in all_assignments:
        team_members[(a["session_id"], a["round_number"], a["team"])].append(a["player_id"])
        if a.get("players"):
            player_names[a["player_id"]] = a["players"]["name"]

    my_team_per_round = {(a["session_id"], a["round_number"]): a["team"] for a in my_assignments}

    opponent_stats: dict = {}
    for game in all_round_games:
        rr_key = (game["session_id"], game["round_number"])
        if rr_key not in my_team_per_round:
            continue
        score_a = game.get("score_a") or 0
        score_b = game.get("score_b") or 0
        if score_a == 0 and score_b == 0:
            continue
        my_team_name = my_team_per_round[rr_key]
        if game["team_a"] == my_team_name:
            opponent_team = game["team_b"]
            player_won = score_a > score_b
        elif game["team_b"] == my_team_name:
            opponent_team = game["team_a"]
            player_won = score_b > score_a
        else:
            continue
        opp_key = (game["session_id"], game["round_number"], opponent_team)
        for opp_id in team_members.get(opp_key, []):
            if opp_id == player_id:
                continue
            if opp_id not in opponent_stats:
                opponent_stats[opp_id] = {"id": opp_id, "name": player_names.get(opp_id, "Unknown"), "games": 0, "wins": 0}
            opponent_stats[opp_id]["games"] += 1
            if player_won:
                opponent_stats[opp_id]["wins"] += 1

    qualified = [v for v in opponent_stats.values() if v["games"] >= MIN_GAMES_NEMESIS]
    if not qualified:
        return None
    for s in qualified:
        s["losses"] = s["games"] - s["wins"]
        s["win_pct"] = round(s["wins"] / s["games"] * 100, 1)
    return min(qualified, key=lambda x: (x["win_pct"], -x["losses"]))


def _load_podium_media(player_id: str, session_ids: list, sb) -> list:
    """
    For each podium finish (place <= PODIUM_CUTOFF), return the session's date,
    place, and any attached media rows (photos + youtube videos).
    """
    standings = sb.table("session_standings") \
        .select("session_id, place, sessions(date)") \
        .eq("player_id", player_id) \
        .in_("session_id", session_ids) \
        .lte("place", PODIUM_CUTOFF) \
        .execute().data

    if not standings:
        return []

    podium_session_ids = [s["session_id"] for s in standings]
    media_rows = fetch_all(
        sb.table("session_media")
        .select("session_id, url, caption, media_type, is_featured")
        .in_("session_id", podium_session_ids)
        .order("is_featured", desc=True)
    )

    media_by_session: dict = defaultdict(list)
    for m in media_rows:
        media_by_session[m["session_id"]].append({
            "url": m["url"],
            "caption": m.get("caption"),
            "media_type": m["media_type"],
            "is_featured": m.get("is_featured", False),
        })

    result = []
    for s in sorted(standings, key=lambda r: ((r.get("sessions") or {}).get("date") or "")):
        result.append({
            "session_id": s["session_id"],
            "date": (s.get("sessions") or {}).get("date"),
            "place": s["place"],
            "media": media_by_session.get(s["session_id"], []),
        })
    return result


@router.get("/{year}/{player_id}")
def get_player_wrapped(year: int, player_id: str):
    """
    Build the full Wrapped recap for one player in one year (revco format only).
    Returns core stats, a win-rate percentile against peers, best teammate,
    top nemesis, and podium-session media for the frontend to display.
    """
    if year < 2020 or year > 2100:
        raise HTTPException(status_code=400, detail="year out of range")

    sb = get_supabase()

    player = sb.table("players") \
        .select("id, name, last_name, avatar_url") \
        .eq("id", player_id) \
        .single().execute()
    if not player.data:
        raise HTTPException(status_code=404, detail="Player not found")

    revco_sessions = _load_revco_sessions(year, sb)
    session_ids = [s["id"] for s in revco_sessions]

    if not session_ids:
        return {
            "player": player.data,
            "year": year,
            "sessions_played": 0,
            "gold_medals": 0,
            "podium_finishes": 0,
            "total_wins": 0,
            "total_games": 0,
            "win_rate": 0.0,
            "win_rate_percentile": 0,
            "peer_count": 0,
            "best_teammate": None,
            "top_nemesis": None,
            "podium_sessions": [],
        }

    all_player_stats = _compute_player_year_stats(session_ids, sb)
    me = all_player_stats.get(player_id, {"sessions_played": 0, "total_wins": 0, "total_games": 0, "win_rate": 0.0})

    # Podium counts come from this player's standings rows directly
    my_standings = sb.table("session_standings") \
        .select("place") \
        .eq("player_id", player_id) \
        .in_("session_id", session_ids) \
        .execute().data
    gold_medals = sum(1 for r in my_standings if r["place"] == 1)
    podium_finishes = sum(1 for r in my_standings if r["place"] <= PODIUM_CUTOFF)

    # Percentile: compare win_rate against every other player in the year's pool
    peer_win_rates = [v["win_rate"] for pid, v in all_player_stats.items() if pid != player_id]
    win_rate_percentile = _percentile(me["win_rate"], peer_win_rates)

    return {
        "player": player.data,
        "year": year,
        "sessions_played": me["sessions_played"],
        "gold_medals": gold_medals,
        "podium_finishes": podium_finishes,
        "total_wins": me["total_wins"],
        "total_games": me["total_games"],
        "win_rate": me["win_rate"],
        "win_rate_percentile": win_rate_percentile,
        "peer_count": len(all_player_stats),
        "best_teammate": _compute_best_teammate(player_id, session_ids, sb),
        "top_nemesis": _compute_top_nemesis(player_id, session_ids, sb),
        "podium_sessions": _load_podium_media(player_id, session_ids, sb),
    }
