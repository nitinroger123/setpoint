"""
Setpoint Wrapped — year-end recap endpoint for a single player.

Scope: revco (round-robin) sessions in a calendar year. Aggregates core stats,
top teammates, toughest nemeses, a win-rate percentile against peers, and a
handful of fun stats — favorite team, clutch round, best session, most-faced
opponent, and perfect-round count. Also returns podium-session media so the UI
can sprinkle photos + youtube videos into the recap.
"""

from collections import defaultdict
from fastapi import APIRouter, HTTPException

from database import get_supabase, fetch_all

router = APIRouter()


MIN_GAMES_TEAMMATE = 4
MIN_GAMES_NEMESIS = 3
PODIUM_CUTOFF = 4
TOP_N_TEAMMATES = 3
TOP_N_NEMESES = 3


def _year_bounds(year: int) -> tuple[str, str]:
    """Return ISO date strings for the first and last day of the given year."""
    return f"{year}-01-01", f"{year}-12-31"


def _is_revco_session(session_row: dict) -> bool:
    """
    A session counts as revco (round-robin) if its series' competition_type_id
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

    for s in stats.values():
        games = s["sessions_played"] * 8
        s["total_games"] = games
        s["win_rate"] = round(s["total_wins"] / games * 100, 1) if games else 0.0

    return stats


def _percentile(target: float, values: list) -> int:
    """Return target's percentile against values (0-100 int, % strictly below)."""
    if not values:
        return 0
    below = sum(1 for v in values if v < target)
    return round(below / len(values) * 100)


# ── Teammate aggregation ──────────────────────────────────────────────────────

def _load_player_round_results(player_id: str, session_ids: list, sb) -> dict:
    """
    Return { (session_id, round_number): {wins, games} } for this player.
    Shared by teammate + clutch-round + perfect-round computations.
    """
    my_games = fetch_all(
        sb.table("game_results")
        .select("session_id, round_number, point_diff")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )
    out: dict = {}
    for g in my_games:
        key = (g["session_id"], g["round_number"])
        if key not in out:
            out[key] = {"wins": 0, "games": 0}
        out[key]["games"] += 1
        if (g["point_diff"] or 0) > 0:
            out[key]["wins"] += 1
    return out


def _compute_best_teammates(
    player_id: str, session_ids: list, sb, round_results: dict, top_n: int = TOP_N_TEAMMATES
) -> list:
    """Top N teammates by win%, minimum MIN_GAMES_TEAMMATE games together."""
    my_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )
    if not my_assignments:
        return []

    all_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team, player_id, players(name, avatar_url)")
        .in_("session_id", session_ids)
    )

    team_members: dict = defaultdict(list)
    player_profiles: dict = {}
    for a in all_assignments:
        team_members[(a["session_id"], a["round_number"], a["team"])].append(a["player_id"])
        if a.get("players"):
            player_profiles[a["player_id"]] = {
                "name": a["players"]["name"],
                "avatar_url": a["players"].get("avatar_url"),
            }

    teammate_stats: dict = {}
    for a in my_assignments:
        team_key = (a["session_id"], a["round_number"], a["team"])
        round_key = (a["session_id"], a["round_number"])
        r = round_results.get(round_key, {"wins": 0, "games": 0})
        for tid in team_members.get(team_key, []):
            if tid == player_id:
                continue
            if tid not in teammate_stats:
                profile = player_profiles.get(tid, {"name": "Unknown", "avatar_url": None})
                teammate_stats[tid] = {
                    "id": tid,
                    "name": profile["name"],
                    "avatar_url": profile["avatar_url"],
                    "games": 0,
                    "wins": 0,
                }
            teammate_stats[tid]["games"] += r["games"]
            teammate_stats[tid]["wins"] += r["wins"]

    qualified = [s for s in teammate_stats.values() if s["games"] >= MIN_GAMES_TEAMMATE]
    for s in qualified:
        s["losses"] = s["games"] - s["wins"]
        s["win_pct"] = round(s["wins"] / s["games"] * 100, 1)
    return sorted(qualified, key=lambda x: (-x["win_pct"], -x["wins"]))[:top_n]


# ── Opponent aggregation ──────────────────────────────────────────────────────

def _compute_opponent_stats(player_id: str, session_ids: list, sb) -> dict:
    """
    Build { opp_player_id: {id, name, avatar_url, games, wins} }.
    Round-robin path: match round_games to player's team assignments.
    Shared by top nemeses + most-faced opponent.
    """
    my_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )
    if not my_assignments:
        return {}

    all_round_games = fetch_all(
        sb.table("round_games")
        .select("session_id, round_number, team_a, team_b, score_a, score_b")
        .in_("session_id", session_ids)
    )
    all_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team, player_id, players(name, avatar_url)")
        .in_("session_id", session_ids)
    )

    team_members: dict = defaultdict(list)
    player_profiles: dict = {}
    for a in all_assignments:
        team_members[(a["session_id"], a["round_number"], a["team"])].append(a["player_id"])
        if a.get("players"):
            player_profiles[a["player_id"]] = {
                "name": a["players"]["name"],
                "avatar_url": a["players"].get("avatar_url"),
            }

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
        for opp_id in team_members.get((game["session_id"], game["round_number"], opponent_team), []):
            if opp_id == player_id:
                continue
            if opp_id not in opponent_stats:
                profile = player_profiles.get(opp_id, {"name": "Unknown", "avatar_url": None})
                opponent_stats[opp_id] = {
                    "id": opp_id,
                    "name": profile["name"],
                    "avatar_url": profile["avatar_url"],
                    "games": 0,
                    "wins": 0,
                }
            opponent_stats[opp_id]["games"] += 1
            if player_won:
                opponent_stats[opp_id]["wins"] += 1

    return opponent_stats


def _top_nemeses(opponent_stats: dict, top_n: int = TOP_N_NEMESES) -> list:
    """Top N opponents with the lowest win% (min MIN_GAMES_NEMESIS games)."""
    qualified = [s for s in opponent_stats.values() if s["games"] >= MIN_GAMES_NEMESIS]
    for s in qualified:
        s["losses"] = s["games"] - s["wins"]
        s["win_pct"] = round(s["wins"] / s["games"] * 100, 1)
    return sorted(qualified, key=lambda x: (x["win_pct"], -x["losses"]))[:top_n]


def _most_faced(opponent_stats: dict) -> dict | None:
    """Return the opponent you went up against the most, regardless of win rate."""
    if not opponent_stats:
        return None
    best = max(opponent_stats.values(), key=lambda s: s["games"])
    best = dict(best)
    best["losses"] = best["games"] - best["wins"]
    best["win_pct"] = round(best["wins"] / best["games"] * 100, 1) if best["games"] else 0.0
    return best


# ── Obscure / fun stats ───────────────────────────────────────────────────────

def _favorite_team(player_id: str, session_ids: list, sb, round_results: dict) -> dict | None:
    """
    Which team color (Aces / Kings / Queens) the player has the highest win% on.
    Returns None if the player never played.
    """
    my_assignments = fetch_all(
        sb.table("round_assignments")
        .select("session_id, round_number, team")
        .eq("player_id", player_id)
        .in_("session_id", session_ids)
    )
    team_tally: dict = defaultdict(lambda: {"games": 0, "wins": 0})
    for a in my_assignments:
        r = round_results.get((a["session_id"], a["round_number"]), {"wins": 0, "games": 0})
        team_tally[a["team"]]["games"] += r["games"]
        team_tally[a["team"]]["wins"] += r["wins"]

    qualified = [
        {"team": team, "games": s["games"], "wins": s["wins"],
         "win_pct": round(s["wins"] / s["games"] * 100, 1) if s["games"] else 0.0}
        for team, s in team_tally.items() if s["games"] > 0
    ]
    if not qualified:
        return None
    return max(qualified, key=lambda x: (x["win_pct"], x["wins"]))


def _clutch_round(round_results: dict) -> dict | None:
    """
    Which round number (1-4) has the highest win rate for this player.
    Returns None if the player played zero rounds.
    """
    per_round: dict = defaultdict(lambda: {"games": 0, "wins": 0})
    for (_, round_number), r in round_results.items():
        per_round[round_number]["games"] += r["games"]
        per_round[round_number]["wins"] += r["wins"]

    qualified = [
        {"round_number": rn, "games": s["games"], "wins": s["wins"],
         "win_pct": round(s["wins"] / s["games"] * 100, 1) if s["games"] else 0.0}
        for rn, s in per_round.items() if s["games"] > 0
    ]
    if not qualified:
        return None
    return max(qualified, key=lambda x: (x["win_pct"], x["wins"]))


def _best_session(player_id: str, session_ids: list, sb) -> dict | None:
    """
    The single session with the highest total_diff for this player.
    Ties broken by total_wins, then by most recent date.
    """
    rows = sb.table("session_standings") \
        .select("session_id, total_wins, total_diff, place, sessions(date)") \
        .eq("player_id", player_id) \
        .in_("session_id", session_ids) \
        .execute().data
    if not rows:
        return None
    best = max(
        rows,
        key=lambda r: (
            r.get("total_diff") or 0,
            r.get("total_wins") or 0,
            (r.get("sessions") or {}).get("date") or "",
        ),
    )
    return {
        "session_id": best["session_id"],
        "date": (best.get("sessions") or {}).get("date"),
        "total_wins": best.get("total_wins") or 0,
        "total_diff": best.get("total_diff") or 0,
        "place": best.get("place"),
    }


def _perfect_rounds(round_results: dict) -> dict:
    """
    Count of rounds where the player won every game played in that round
    (in revco 4s, 2 games per round, so a "perfect round" is a 2-0 sweep).
    """
    total_rounds = 0
    perfect = 0
    for r in round_results.values():
        if r["games"] == 0:
            continue
        total_rounds += 1
        if r["wins"] == r["games"]:
            perfect += 1
    return {"count": perfect, "total_rounds": total_rounds}


# ── Podium media ──────────────────────────────────────────────────────────────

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


# ── Endpoint ──────────────────────────────────────────────────────────────────

@router.get("/{year}/{player_id}")
def get_player_wrapped(year: int, player_id: str):
    """
    Build the Wrapped recap for one player in one calendar year (revco only).
    Returns core stats, top-3 teammates + nemeses with avatars, win-rate
    percentile vs peers, five fun stats, and podium-session media.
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

    empty_response = {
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
        "best_teammates": [],
        "top_nemeses": [],
        "fun_stats": {
            "favorite_team": None,
            "clutch_round": None,
            "best_session": None,
            "most_faced": None,
            "perfect_rounds": {"count": 0, "total_rounds": 0},
        },
        "podium_sessions": [],
    }

    if not session_ids:
        return empty_response

    all_player_stats = _compute_player_year_stats(session_ids, sb)
    me = all_player_stats.get(player_id, {"sessions_played": 0, "total_wins": 0, "total_games": 0, "win_rate": 0.0})

    my_standings = sb.table("session_standings") \
        .select("place") \
        .eq("player_id", player_id) \
        .in_("session_id", session_ids) \
        .execute().data
    gold_medals = sum(1 for r in my_standings if r["place"] == 1)
    podium_finishes = sum(1 for r in my_standings if r["place"] <= PODIUM_CUTOFF)

    peer_win_rates = [v["win_rate"] for pid, v in all_player_stats.items() if pid != player_id]
    win_rate_percentile = _percentile(me["win_rate"], peer_win_rates)

    round_results = _load_player_round_results(player_id, session_ids, sb)
    opponent_stats = _compute_opponent_stats(player_id, session_ids, sb)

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
        "best_teammates": _compute_best_teammates(player_id, session_ids, sb, round_results),
        "top_nemeses": _top_nemeses(opponent_stats),
        "fun_stats": {
            "favorite_team": _favorite_team(player_id, session_ids, sb, round_results),
            "clutch_round": _clutch_round(round_results),
            "best_session": _best_session(player_id, session_ids, sb),
            "most_faced": _most_faced(opponent_stats),
            "perfect_rounds": _perfect_rounds(round_results),
        },
        "podium_sessions": _load_podium_media(player_id, session_ids, sb),
    }
