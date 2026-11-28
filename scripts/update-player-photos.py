#!/usr/bin/env python3
"""Refresh Matchday's static ESPN ID -> Premier League portrait lookup.

Run from any directory: python3 scripts/update-player-photos.py
Only the standard library is needed. All source requests must succeed before
the existing manifest is atomically replaced. No fuzzy player-name matching.

The photo template is the one used by fantasy.premierleague.com's player
component (verified 2026-11-28), with the bootstrap API's non-temporary code.
ESPN still provides portraits directly for players outside this supplement.
"""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unicodedata
from urllib.request import Request, urlopen


FPL_URL = "https://fantasy.premierleague.com/api/bootstrap-static/"
ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1"
TEAMS_URL = ESPN_BASE + "/teams?limit=500"
PHOTO_BASE = "https://resources.premierleague.com/premierleague25/photos/players/110x140"
TRANSLITERATION = str.maketrans({"ø": "o", "ł": "l", "đ": "d", "ð": "d", "ı": "i", "þ": "th"})


def normalized(value):
    value = unicodedata.normalize("NFKD", str(value or "").casefold().translate(TRANSLITERATION))
    return re.sub(r"[^a-z0-9]", "", value)


def names(*values):
    return {normalized(value) for value in values if normalized(value)}


def fetch_json(url):
    request = Request(url, headers={"Accept": "application/json", "User-Agent": "Matchday-photo-manifest/1.0"})
    with urlopen(request, timeout=25) as response:
        result = json.load(response)
    if not isinstance(result, dict):
        raise ValueError("Expected an object from " + url)
    return result


def fpl_names(player):
    first = str(player.get("first_name") or "").strip()
    last = str(player.get("second_name") or "").strip()
    web = str(player.get("web_name") or "").strip()
    if not first or not last:
        return set(), set()
    # Exact published full names and deterministic display-name variants.
    # ESPN often omits middle names (e.g. Bruno Borges Fernandes).
    full = names(first + " " + last, last + " " + first, first + " " + web,
                 first.split()[0] + " " + last, first + " " + last.split()[-1],
                 first + " " + last.split()[0],
                 first.split()[0] + " " + web,
                 first.split()[0] + " " + last.split()[-1], web,
                 first if len(first.split()) > 1 else "")
    short = names(first[0] + " " + last, first[0] + " " + web,
                  first[0] + " " + last.split()[-1], web)
    return full, short


def espn_names(athlete):
    full = names(athlete.get("fullName"), athlete.get("displayName"),
                 str(athlete.get("firstName") or "") + " " + str(athlete.get("lastName") or ""))
    return full, names(athlete.get("shortName"))


def team_pairs(fpl, espn):
    rows = espn.get("sports", [{}])[0].get("leagues", [{}])[0].get("teams", [])
    espn_teams = [row["team"] for row in rows if isinstance(row, dict) and isinstance(row.get("team"), dict)]
    fpl_teams = fpl.get("teams", [])
    if len(fpl_teams) != 20 or len(espn_teams) != 20:
        raise ValueError("Expected the complete 20-team Premier League from both providers")
    result = []
    used = set()
    for team in fpl_teams:
        matches = [other for other in espn_teams if normalized(team.get("name")) in
                   names(other.get("name"), other.get("displayName"), other.get("shortDisplayName"))]
        if len(matches) != 1 or str(matches[0].get("id")) in used:
            raise ValueError("Cannot uniquely match team: " + str(team.get("name")))
        other = matches[0]
        used.add(str(other["id"]))
        result.append((team, other))
    return result


def match_roster(pair, roster, fpl_players):
    fpl_team, espn_team = pair
    athletes = roster.get("athletes")
    if not isinstance(athletes, list) or len(athletes) < 11:
        raise ValueError("Incomplete roster for " + espn_team["displayName"])
    if str(roster.get("team", {}).get("id")) != str(espn_team["id"]):
        raise ValueError("Wrong roster returned for " + espn_team["displayName"])
    if not all(isinstance(a, dict) and str(a.get("id", "")).isdigit() for a in athletes):
        raise ValueError("Invalid athlete IDs for " + espn_team["displayName"])
    candidates = [p for p in fpl_players if p.get("team") == fpl_team["id"]]
    indexed = [(p, *fpl_names(p)) for p in candidates]
    proposed = []
    unmatched = []
    for athlete in athletes:
        full, short = espn_names(athlete)
        matches = [p for p, f, s in indexed if full & f]
        if not matches:
            matches = [p for p, f, s in indexed if short & s]
        # Both ambiguity and missing source photos retain the in-app fallback.
        if len(matches) != 1:
            unmatched.append(athlete.get("displayName", str(athlete["id"])))
            continue
        player = matches[0]
        proposed.append((athlete, player))
    counts = Counter(p["id"] for _, p in proposed)
    result = {}
    for athlete, player in proposed:
        if counts[player["id"]] != 1:
            unmatched.append(athlete.get("displayName", str(athlete["id"])))
            continue
        result[str(athlete["id"])] = PHOTO_BASE + "/" + str(player["code"]) + ".png"
    if len(result) < 11:
        raise ValueError("Too few reliable matches for " + espn_team["displayName"])
    coverage = {"team": espn_team["displayName"], "espnTeamId": str(espn_team["id"]),
                "matched": len(result), "unmatched": len(unmatched)}
    return result, coverage, unmatched


def build_manifest(fpl, espn, rosters):
    pairs = team_pairs(fpl, espn)
    raw_players = fpl.get("elements")
    if not isinstance(raw_players, list) or len(raw_players) < 400:
        raise ValueError("Incomplete FPL player list")
    players = [p for p in raw_players if isinstance(p, dict) and
               not p.get("has_temporary_code") and str(p.get("code", "")).isdigit() and
               int(p["code"]) > 0 and isinstance(p.get("id"), int)]
    merged, by_team = {}, []
    for pair in pairs:
        roster = rosters[str(pair[1]["id"])]
        matched, coverage, unmatched = match_roster(pair, roster, players)
        # Transfers can briefly appear in two rosters. Keep only consistent IDs.
        for athlete_id, url in matched.items():
            if athlete_id in merged and merged[athlete_id] != url:
                raise ValueError("Conflicting photo for ESPN athlete " + athlete_id)
            merged[athlete_id] = url
        by_team.append(coverage)
        print(coverage["team"] + ": " + str(coverage["matched"]) + " matched, " +
              str(coverage["unmatched"]) + " unmatched" +
              (" (" + ", ".join(unmatched) + ")" if unmatched else ""))
    if len(merged) < 350:
        raise ValueError("Unexpectedly low coverage; existing manifest preserved")
    return {
        "schemaVersion": 1,
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "sources": {"fpl": FPL_URL, "espnTeams": TEAMS_URL,
                    "espnRosterTemplate": ESPN_BASE + "/teams/{id}/roster",
                    "photoBase": PHOTO_BASE,
                    "photoTemplateSource": "https://fantasy.premierleague.com/"},
        "coverage": {"teams": len(by_team), "matched": len(merged),
                     "unmatched": sum(t["unmatched"] for t in by_team), "byTeam": by_team},
        "players": dict(sorted(merged.items(), key=lambda item: int(item[0])))
    }


def write_manifest(path, manifest):
    if path.exists():
        previous = json.loads(path.read_text(encoding="utf-8"))
        old_count = len(previous.get("players", {}))
        if len(manifest["players"]) < old_count * 0.8:
            raise ValueError("Coverage dropped by more than 20%; existing manifest preserved")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=path.name + ".", suffix=".tmp", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(manifest, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "player-photos.json")
    args = parser.parse_args()
    try:
        with ThreadPoolExecutor(max_workers=6) as pool:
            fpl_future = pool.submit(fetch_json, FPL_URL)
            teams_future = pool.submit(fetch_json, TEAMS_URL)
            fpl, espn = fpl_future.result(), teams_future.result()
            pairs = team_pairs(fpl, espn)
            jobs = {str(team["id"]): pool.submit(fetch_json, ESPN_BASE + "/teams/" + str(team["id"]) + "/roster")
                    for _, team in pairs}
            rosters = {team_id: job.result() for team_id, job in jobs.items()}
        manifest = build_manifest(fpl, espn, rosters)
        write_manifest(args.output, manifest)
        print("Saved " + str(manifest["coverage"]["matched"]) + " player photos to " + str(args.output))
    except Exception as error:
        print("Photo refresh failed; existing manifest was not changed: " + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
