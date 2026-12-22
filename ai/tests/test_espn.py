from __future__ import annotations

import unittest

from app.espn import (
    STATE_CANCELLED,
    STATE_FINISHED,
    STATE_LIVE,
    STATE_POSTPONED,
    STATE_PRE,
    american_to_decimal,
    parse_scoreboard,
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


if __name__ == "__main__":
    unittest.main()
