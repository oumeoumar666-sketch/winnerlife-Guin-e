from __future__ import annotations

import unittest
from datetime import datetime, timezone

import httpx

from app.espn import (
    SPORT_AMERICAN_FOOTBALL,
    SPORT_BASKETBALL,
    STATE_CANCELLED,
    STATE_FINISHED,
    STATE_LIVE,
    STATE_POSTPONED,
    STATE_PRE,
    EspnClient,
    american_to_decimal,
    parse_scoreboard,
    sport_for_league,
)


def _competitor(home_away: str, name: str, score=None, linescores=None):
    competitor = {
        "homeAway": home_away,
        "team": {"displayName": name},
    }
    if score is not None:
        competitor["score"] = str(score)
    if linescores is not None:
        competitor["linescores"] = [{"value": item} for item in linescores]
    return competitor


def _event(
    event_id="1001",
    *,
    home="Arsenal",
    away="Chelsea",
    date="2026-12-26T15:00:00Z",
    state="pre",
    completed=False,
    detail="Scheduled",
    short="Scheduled",
    clock="0'",
    minute_clock=None,
    period=1,
    home_score=None,
    away_score=None,
    home_lines=None,
    away_lines=None,
    odds=None,
):
    competition = {
        "status": {
            "clock": minute_clock if minute_clock is not None else 0,
            "displayClock": clock,
            "period": period,
            "type": {
                "state": state,
                "completed": completed,
                "detail": detail,
                "shortDetail": short,
                "description": detail,
            },
        },
        "competitors": [
            _competitor("home", home, home_score, home_lines),
            _competitor("away", away, away_score, away_lines),
        ],
    }
    if odds is not None:
        competition["odds"] = [odds]
    return {
        "id": event_id,
        "date": date,
        "name": f"{home} vs. {away}",
        "competitions": [competition],
    }


def _odds():
    return {
        "overUnder": 2.5,
        "homeTeamOdds": {"moneyLine": -120},
        "drawOdds": {"moneyLine": 160},
        "awayTeamOdds": {"moneyLine": 300},
        "total": {
            "over": {"close": {"odds": "-110"}},
            "under": {"close": {"odds": "-110"}},
        },
    }


def _basketball_odds():
    """Bloc DraftKings NBA réel : moneyline 2 issues, spread, total de points."""
    return {
        "provider": {"id": "100", "name": "DraftKings"},
        "overUnder": 219.5,
        "moneyline": {
            "home": {"close": {"odds": "-150"}},
            "away": {"close": {"odds": "+130"}},
        },
        "pointSpread": {
            "home": {"close": {"line": "-2.5", "odds": "-110"}},
            "away": {"close": {"line": "+2.5", "odds": "-110"}},
        },
        "total": {
            "over": {"close": {"odds": "-110"}},
            "under": {"close": {"odds": "-110"}},
        },
    }


def _parse_multi(events, *, league, league_label, sport):
    return parse_scoreboard(
        {"events": events},
        league=league,
        league_label=league_label,
        sport=sport,
    )


def _parse(events, **kwargs):
    return parse_scoreboard(
        {"events": events},
        league="eng.1",
        league_label="Premier League",
        **kwargs,
    )


class OddsConversionTests(unittest.TestCase):
    def test_american_to_decimal(self):
        self.assertEqual(american_to_decimal("+110"), 2.1)
        self.assertEqual(american_to_decimal(-120), 1.833)
        self.assertEqual(american_to_decimal("+100"), 2.0)
        self.assertEqual(american_to_decimal(-200), 1.5)
        self.assertIsNone(american_to_decimal(0))
        self.assertIsNone(american_to_decimal("abc"))
        self.assertIsNone(american_to_decimal(None))

    def test_parse_pre_match_with_odds(self):
        matches = _parse([_event(odds=_odds())], margin_percent=6.0)
        self.assertEqual(len(matches), 1)
        match = matches[0]
        self.assertEqual(match.external_id, "1001")
        self.assertEqual(match.home_team, "Arsenal")
        self.assertEqual(match.away_team, "Chelsea")
        self.assertEqual(match.league_label, "Premier League")
        self.assertEqual(match.state, STATE_PRE)
        self.assertEqual(match.starts_at.isoformat(), "2026-12-26T15:00:00+00:00")
        self.assertAlmostEqual(match.odds.home, 1.833)
        self.assertAlmostEqual(match.odds.draw, 2.6)
        self.assertEqual(match.odds.away, 4.0)
        self.assertTrue(match.odds.complete_match_result())
        # Double chance : probabilité implicite additionnée puis marge 6 %
        # (arrondie au millième comme la cote simple).
        fair_hd = 1 / (1 / 1.833 + 1 / 2.6)
        self.assertAlmostEqual(
            match.odds.home_or_draw, round(round(fair_hd, 3) * 0.94, 3)
        )
        self.assertLess(match.odds.home_or_draw, fair_hd)
        self.assertGreaterEqual(match.odds.home_or_draw, 1.01)
        self.assertEqual(match.odds.over, 1.909)
        self.assertEqual(match.odds.under, 1.909)
        self.assertEqual(match.odds.totals_line, 2.5)

    def test_parse_draftkings_moneyline_format(self):
        # Format réel ESPN/DraftKings (décembre 2026) : le 1X2 est imbriqué
        # dans `moneyline.home/away.close.odds` et `drawOdds.moneyLine`.
        draftkings = {
            "overUnder": 3.5,
            "provider": {"id": "100", "name": "DraftKings"},
            "moneyline": {
                "displayName": "Moneyline",
                "home": {"open": {"odds": "+120"}, "close": {"odds": "+115"}},
                "away": {"open": {"odds": "+210"}, "close": {"odds": "+225"}},
            },
            "drawOdds": {"moneyLine": 245},
            "total": {
                "over": {"open": {"odds": "+110"}, "close": {"odds": "+125"}},
                "under": {"open": {"odds": "-150"}, "close": {"odds": "-165"}},
            },
        }
        match = _parse([_event(odds=draftkings)])[0]
        self.assertAlmostEqual(match.odds.home, 2.15)
        self.assertAlmostEqual(match.odds.draw, 3.45)
        self.assertAlmostEqual(match.odds.away, 3.25)
        self.assertTrue(match.odds.complete_match_result())
        self.assertIsNotNone(match.odds.home_or_draw)
        self.assertIsNotNone(match.odds.home_or_away)
        self.assertIsNotNone(match.odds.draw_or_away)
        self.assertEqual(match.odds.over, 2.25)
        self.assertEqual(match.odds.under, 1.606)
        self.assertEqual(match.odds.totals_line, 3.5)

    def test_decimal_odds_are_not_treated_as_american(self):
        decimal_format = {
            "homeTeamOdds": {"moneyLine": 1.8},
            "drawOdds": {"moneyLine": 3.4},
            "awayTeamOdds": {"moneyLine": 4.2},
        }
        match = _parse([_event(odds=decimal_format)])[0]
        self.assertEqual(match.odds.home, 1.8)
        self.assertEqual(match.odds.draw, 3.4)
        self.assertEqual(match.odds.away, 4.2)
        self.assertTrue(match.odds.complete_match_result())

    def test_best_odds_block_is_chosen_without_mixing_providers(self):
        incomplete = {
            "provider": {"name": "Sans 1X2"},
            "overUnder": 2.5,
            "total": {
                "over": {"close": {"odds": "-110"}},
                "under": {"close": {"odds": "-110"}},
            },
        }
        complete = {
            "provider": {"name": "DraftKings"},
            "overUnder": 3.5,
            "moneyline": {
                "home": {"close": {"odds": "+115"}},
                "away": {"close": {"odds": "+225"}},
            },
            "drawOdds": {"moneyLine": 245},
            "total": {
                "over": {"close": {"odds": "+125"}},
                "under": {"close": {"odds": "-165"}},
            },
        }
        event = _event()
        event["competitions"][0]["odds"] = [incomplete, complete]
        match = _parse([event])[0]
        self.assertEqual(match.odds.home, 2.15)
        self.assertEqual(match.odds.draw, 3.45)
        self.assertEqual(match.odds.away, 3.25)
        self.assertEqual(match.odds.totals_line, 3.5)

    def test_overround_above_cap_drops_main_odds(self):
        # Trois cotes à +150 (2,50 décimales) : sur-marge 3 / 2,5 = 1,20 > 1,10.
        inflated = _odds()
        inflated["homeTeamOdds"]["moneyLine"] = 150
        inflated["drawOdds"]["moneyLine"] = 150
        inflated["awayTeamOdds"]["moneyLine"] = 150
        match = _parse([_event(odds=inflated)], max_overround=1.1)[0]
        self.assertIsNone(match.odds.home)
        self.assertFalse(match.odds.complete_match_result())

    def test_missing_odds_gives_empty_odds(self):
        match = _parse([_event()])[0]
        self.assertIsNone(match.odds.home)
        self.assertIsNone(match.odds.totals_line)

    def test_match_without_home_or_away_is_ignored(self):
        broken = _event()
        broken["competitions"][0]["competitors"] = broken["competitions"][0]["competitors"][:1]
        self.assertEqual(_parse([broken]), [])

    def test_football_derives_draw_no_bet_and_parses_handicap(self):
        raw = _odds()
        raw["pointSpread"] = {
            "home": {"close": {"line": "-1.5", "odds": "-105"}},
            "away": {"close": {"line": "+1.5", "odds": "-115"}},
        }
        match = _parse([_event(odds=raw)], margin_percent=6.0)[0]
        self.assertEqual(match.odds.handicap_line, -1.5)
        self.assertEqual(match.odds.handicap_home, 1.952)
        self.assertEqual(match.odds.handicap_away, 1.87)
        self.assertTrue(match.odds.complete_handicap())
        # Remis à zéro dérivé du 1X2 (marge 6 %).
        self.assertEqual(match.odds.draw_no_bet_home, 1.371)
        self.assertEqual(match.odds.draw_no_bet_away, 2.991)
        self.assertTrue(match.odds.complete_draw_no_bet())
        payload = match.odds.to_backend()
        self.assertEqual(payload["handicapLine"], -1.5)
        self.assertEqual(payload["handicapHome"], 1.952)
        self.assertEqual(payload["drawNoBetHome"], 1.371)
        self.assertEqual(payload["drawNoBetAway"], 2.991)

    def test_basketball_two_way_moneyline_spread_and_total_points(self):
        match = _parse_multi(
            [_event(odds=_basketball_odds())],
            league="nba",
            league_label="NBA",
            sport=SPORT_BASKETBALL,
        )[0]
        self.assertEqual(match.sport, SPORT_BASKETBALL)
        self.assertEqual(match.odds.home, 1.667)
        self.assertEqual(match.odds.away, 2.3)
        self.assertIsNone(match.odds.draw)
        self.assertTrue(match.odds.complete_match_result(two_way=True))
        self.assertFalse(match.odds.complete_match_result(two_way=False))
        self.assertEqual(match.odds.handicap_line, -2.5)
        self.assertEqual(match.odds.handicap_home, 1.909)
        self.assertEqual(match.odds.handicap_away, 1.909)
        self.assertEqual(match.odds.totals_line, 219.5)
        self.assertEqual(match.odds.over, 1.909)
        self.assertEqual(match.odds.under, 1.909)
        # Aucun marché football inventé pour le basket.
        self.assertIsNone(match.odds.home_or_draw)
        self.assertIsNone(match.odds.draw_no_bet_home)

    def test_nfl_spread_fallback_and_two_way_moneyline(self):
        raw = {
            "provider": {"name": "DraftKings"},
            "overUnder": 36.5,
            "spread": -7.0,
            "moneyline": {
                "home": {"close": {"odds": "-371"}},
                "away": {"close": {"odds": "+296"}},
            },
            "pointSpread": {
                "home": {"close": {"odds": "-110"}},
                "away": {"close": {"odds": "-110"}},
            },
            "total": {
                "over": {"close": {"odds": "-110"}},
                "under": {"close": {"odds": "-110"}},
            },
        }
        match = _parse_multi(
            [_event(odds=raw)],
            league="nfl",
            league_label="NFL",
            sport=SPORT_AMERICAN_FOOTBALL,
        )[0]
        self.assertEqual(match.sport, SPORT_AMERICAN_FOOTBALL)
        self.assertEqual(match.odds.home, 1.27)
        self.assertEqual(match.odds.away, 3.96)
        self.assertIsNone(match.odds.draw)
        self.assertEqual(match.odds.handicap_line, -7.0)
        self.assertEqual(match.odds.handicap_home, 1.909)
        self.assertEqual(match.odds.handicap_away, 1.909)
        self.assertEqual(match.odds.totals_line, 36.5)

    def test_best_odds_prefers_complete_block_for_basketball(self):
        moneyline_only = {
            "provider": {"name": "Sans handicap"},
            "moneyline": {
                "home": {"close": {"odds": "-150"}},
                "away": {"close": {"odds": "+130"}},
            },
        }
        event = _event(odds=_basketball_odds())
        event["competitions"][0]["odds"] = [moneyline_only, _basketball_odds()]
        match = _parse_multi(
            [event],
            league="nba",
            league_label="NBA",
            sport=SPORT_BASKETBALL,
        )[0]
        self.assertTrue(match.odds.complete_match_result(two_way=True))
        self.assertTrue(match.odds.complete_handicap())
        self.assertEqual(match.odds.totals_line, 219.5)

    def test_basketball_overtime_counts_in_final_score(self):
        match = _parse_multi(
            [
                _event(
                    state="post",
                    completed=True,
                    detail="Final/OT",
                    short="FINAL/OT",
                    period=5,
                    home_score=121,
                    away_score=118,
                    home_lines=[28, 25, 24, 26, 18],
                    away_lines=[26, 30, 23, 24, 15],
                )
            ],
            league="nba",
            league_label="NBA",
            sport=SPORT_BASKETBALL,
        )[0]
        self.assertEqual(match.state, STATE_FINISHED)
        self.assertEqual(match.score, (121, 118))
        self.assertEqual(match.regulation_score, (121, 118))
        self.assertFalse(match.settlement_uncertain)

    def test_sport_for_league(self):
        self.assertEqual(sport_for_league("eng.1"), "football")
        self.assertEqual(sport_for_league("nba"), "basketball")
        self.assertEqual(sport_for_league("nfl"), "american_football")


class LiveAndSettlementParsingTests(unittest.TestCase):
    def test_live_state(self):
        match = _parse(
            [_event(state="in", short="67'", clock="67'", period=2, home_score=2, away_score=1)]
        )[0]
        self.assertEqual(match.state, STATE_LIVE)
        self.assertEqual(match.score, (2, 1))
        self.assertEqual(match.minute, 67)
        self.assertEqual(match.period, "67'")
        self.assertEqual(match.detail, "67'")

    def test_halftime_minute(self):
        match = _parse(
            [_event(state="in", short="HT", clock="0'", period=2, home_score=0, away_score=0)]
        )[0]
        self.assertEqual(match.minute, 0)
        self.assertEqual(match.period, "HT")

    def test_finished_normal_time_uses_score(self):
        match = _parse(
            [
                _event(
                    state="post",
                    completed=True,
                    detail="Full Time",
                    short="FT",
                    period=2,
                    home_score=3,
                    away_score=2,
                )
            ]
        )[0]
        self.assertEqual(match.state, STATE_FINISHED)
        self.assertEqual(match.score, (3, 2))
        self.assertEqual(match.regulation_score, (3, 2))
        self.assertFalse(match.settlement_uncertain)

    def test_finished_extra_time_uses_first_two_linescores(self):
        match = _parse(
            [
                _event(
                    state="post",
                    completed=True,
                    detail="Full Time",
                    short="AET",
                    period=4,
                    home_score=3,
                    away_score=2,
                    home_lines=[1, 1, 0, 1],
                    away_lines=[1, 0, 0, 1],
                )
            ]
        )[0]
        self.assertEqual(match.state, STATE_FINISHED)
        self.assertEqual(match.regulation_score, (2, 1))
        self.assertFalse(match.settlement_uncertain)

    def test_extra_time_without_linescores_requires_manual_settlement(self):
        match = _parse(
            [
                _event(
                    state="post",
                    completed=True,
                    detail="Full Time",
                    short="Pens",
                    period=4,
                    home_score=3,
                    away_score=2,
                )
            ]
        )[0]
        self.assertIsNone(match.regulation_score)
        self.assertTrue(match.settlement_uncertain)

    def test_postponed_and_cancelled(self):
        postponed = _parse(
            [_event(state="post", completed=False, detail="Postponed", short="PPD")]
        )[0]
        self.assertEqual(postponed.state, STATE_POSTPONED)
        cancelled = _parse(
            [_event(state="post", completed=False, detail="Canceled", short="CANC")]
        )[0]
        self.assertEqual(cancelled.state, STATE_CANCELLED)

    def test_scheduled_match_never_reports_negative_score(self):
        match = _parse([_event(state="pre", short="Scheduled")])[0]
        self.assertIsNone(match.home_goals)
        self.assertIsNone(match.away_goals)


class EspnClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_fetch_league_sends_day_and_uses_french_label(self):
        seen = {}

        def handler(request):
            seen["url"] = str(request.url)
            seen["user_agent"] = request.headers.get("user-agent", "")
            return httpx.Response(
                200,
                json={
                    "events": [
                        _event(
                            event_id="401878737",
                            home="Aston Villa",
                            away="Leeds United",
                            odds=_odds(),
                        )
                    ]
                },
            )

        client = EspnClient(transport=httpx.MockTransport(handler))
        matches = await client.fetch_league(
            "eng.1", day=datetime(2026, 12, 26, tzinfo=timezone.utc)
        )
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0].league_label, "Premier League")
        self.assertIn("eng.1/scoreboard", seen["url"])
        self.assertIn("dates=20261226", seen["url"])
        self.assertIn("Mozilla", seen["user_agent"])

    async def test_fetch_nba_routes_to_basketball_endpoint(self):
        seen = {}

        def handler(request):
            seen["url"] = str(request.url)
            return httpx.Response(
                200,
                json={"events": [_event(odds=_basketball_odds())]},
            )

        client = EspnClient(transport=httpx.MockTransport(handler))
        matches = await client.fetch_league(
            "nba", day=datetime(2026, 12, 23, tzinfo=timezone.utc)
        )
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0].sport, SPORT_BASKETBALL)
        self.assertEqual(matches[0].league_label, "NBA")
        self.assertIn("/basketball/nba/scoreboard", seen["url"])
        self.assertIn("dates=20261223", seen["url"])
        self.assertEqual(matches[0].odds.totals_line, 219.5)

    async def test_fetch_nfl_routes_to_football_endpoint(self):
        seen = {}

        def handler(request):
            seen["url"] = str(request.url)
            return httpx.Response(200, json={"events": [_event(odds=_odds())]})

        client = EspnClient(transport=httpx.MockTransport(handler))
        matches = await client.fetch_league(
            "nfl", day=datetime(2026, 12, 24, tzinfo=timezone.utc)
        )
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0].sport, SPORT_AMERICAN_FOOTBALL)
        self.assertEqual(matches[0].league_label, "NFL")
        self.assertIn("/football/nfl/scoreboard", seen["url"])
        self.assertIn("dates=20261224", seen["url"])


if __name__ == "__main__":
    unittest.main()
