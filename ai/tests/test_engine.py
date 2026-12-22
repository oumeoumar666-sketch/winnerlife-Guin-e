from __future__ import annotations

import copy
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

from app.backend import BackendError
from app.config import AiConfig
from app.engine import AiEngine
from app.espn import (
    STATE_CANCELLED,
    STATE_FINISHED,
    STATE_LIVE,
    STATE_POSTPONED,
    STATE_PRE,
    SourceError,
    SourceMatch,
    SourceOdds,
)
from app.storage import AiStorage

BASE = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)


def default_odds(**overrides):
    values = {
        "home": 1.8,
        "draw": 3.4,
        "away": 4.2,
        "home_or_draw": 1.2,
        "home_or_away": 1.3,
        "draw_or_away": 1.9,
        "over": 1.9,
        "under": 1.9,
        "totals_line": 2.5,
    }
    values.update(overrides)
    return SourceOdds(**values)


def make_match(
    external_id="e1",
    *,
    state=STATE_PRE,
    starts_at=BASE + timedelta(hours=24),
    home="Arsenal",
    away="Chelsea",
    league="eng.1",
    label="Premier League",
    home_goals=None,
    away_goals=None,
    odds=None,
    minute=None,
    period=None,
    regulation_score=None,
    uncertain=False,
    detail="",
):
    if odds is None and state == STATE_PRE:
        odds = default_odds()
    if (
        state == STATE_FINISHED
        and regulation_score is None
        and not uncertain
        and home_goals is not None
        and away_goals is not None
    ):
        regulation_score = (home_goals, away_goals)
    return SourceMatch(
        external_id=external_id,
        league=league,
        league_label=label,
        home_team=home,
        away_team=away,
        starts_at=starts_at,
        state=state,
        detail=detail,
        minute=minute,
        period=period,
        home_goals=home_goals,
        away_goals=away_goals,
        odds=odds or SourceOdds(),
        regulation_score=regulation_score,
        settlement_uncertain=uncertain,
    )


class FakeSource:
    def __init__(self, matches=None, fail_leagues=None):
        self.matches = list(matches or [])
        self.fail_leagues = set(fail_leagues or [])
        self.calls = 0

    async def fetch_league(self, league, *, day, **kwargs):
        self.calls += 1
        if league in self.fail_leagues:
            raise SourceError(f"Panne simulée {league}")
        return [item for item in self.matches if item.league == league]


class FakeBackend:
    base_url = "http://fake-backend"

    def __init__(self):
        self.matches = {}
        self.calls = []
        self._sequence = 0

    def _payload_markets(self, payload):
        flags = payload.get("markets") or {}
        odds = payload.get("odds") or {}
        enabled = {
            "matchResult": bool(flags.get("matchResult", True)),
            "doubleChance": bool(flags.get("doubleChance", True)),
            "totals": bool(flags.get("totals", True)),
        }
        return {
            "matchResult": {
                "enabled": enabled["matchResult"],
                "odds": {
                    "home": odds.get("home"),
                    "draw": odds.get("draw"),
                    "away": odds.get("away"),
                }
                if enabled["matchResult"]
                else None,
            },
            "doubleChance": {
                "enabled": enabled["doubleChance"],
                "odds": {
                    "homeOrDraw": odds.get("homeOrDraw"),
                    "homeOrAway": odds.get("homeOrAway"),
                    "drawOrAway": odds.get("drawOrAway"),
                }
                if enabled["doubleChance"]
                else None,
            },
            "totals": {
                "enabled": enabled["totals"],
                "line": payload.get("totalsLine") if enabled["totals"] else None,
                "odds": {
                    "over": odds.get("over"),
                    "under": odds.get("under"),
                }
                if enabled["totals"]
                else None,
            },
        }

    def find_by_ext(self, external_id):
        for match in self.matches.values():
            if match["externalId"] == external_id:
                return match
        return None

    def seed(
        self,
        external_id,
        *,
        starts_at,
        status="open",
        live=None,
        odds=None,
        ai_managed=True,
        source="espn",
        home="Arsenal",
        away="Chelsea",
        competition="Premier League",
        external=True,
    ):
        self._sequence += 1
        odds = default_odds() if odds is None and live is None else odds
        payload = {
            "markets": {
                "matchResult": bool(odds),
                "doubleChance": bool(odds),
                "totals": bool(odds),
            },
            "odds": {
                "home": odds.home,
                "draw": odds.draw,
                "away": odds.away,
                "homeOrDraw": odds.home_or_draw,
                "homeOrAway": odds.home_or_away,
                "drawOrAway": odds.draw_or_away,
                "over": odds.over,
                "under": odds.under,
            }
            if odds
            else {},
            "totalsLine": odds.totals_line if odds else None,
        }
        match = {
            "id": f"match-{self._sequence}",
            "homeTeam": home,
            "awayTeam": away,
            "competition": competition,
            "startsAt": starts_at.isoformat().replace("+00:00", "Z"),
            "status": status,
            "markets": self._payload_markets(payload),
            "score": None,
            "live": live,
            "source": source if external else None,
            "externalId": external_id if external else None,
            "aiManaged": ai_managed,
            "cancelReason": None,
        }
        self.matches[match["id"]] = match
        return match

    async def list_matches(self, *, status="all", limit=100):
        items = list(self.matches.values())
        if status == "upcoming":
            items = [m for m in items if m["status"] in ("open", "closed")]
        elif status != "all":
            items = [m for m in items if m["status"] == status]
        return copy.deepcopy(items[:limit])

    async def import_match(self, payload):
        self.calls.append(("import", copy.deepcopy(payload)))
        existing = self.find_by_ext(payload["externalId"])
        created = existing is None
        if existing is None:
            self._sequence += 1
            existing = {
                "id": f"match-{self._sequence}",
                "status": "open",
                "cancelReason": None,
                "score": None,
                "live": None,
            }
            self.matches[existing["id"]] = existing
        if created or existing["status"] == "open":
            existing.update(
                {
                    "homeTeam": payload["homeTeam"],
                    "awayTeam": payload["awayTeam"],
                    "competition": payload["competition"],
                    "startsAt": payload["startsAt"],
                    "markets": self._payload_markets(payload),
                    "source": payload["source"],
                    "externalId": payload["externalId"],
                    "aiManaged": bool(payload.get("aiManaged", True)),
                }
            )
        live = payload.get("live")
        if live and existing["status"] not in ("settled", "cancelled"):
            existing["status"] = "live"
            existing["live"] = dict(live)
        elif created:
            existing["status"] = "open"
        return {"success": True, "match": copy.deepcopy(existing), "created": created}

    async def set_live(self, match_id, **payload):
        self.calls.append(("live", match_id, payload))
        match = self.matches[match_id]
        if match["status"] in ("settled", "cancelled"):
            raise BackendError("État incompatible", code="invalid_state", status=409)
        match["status"] = "live"
        match["live"] = {
            "homeGoals": payload["homeGoals"],
            "awayGoals": payload["awayGoals"],
            "minute": payload.get("minute"),
            "period": payload.get("period"),
        }
        return {"success": True, "match": copy.deepcopy(match)}

    async def close_match(self, match_id):
        self.calls.append(("close", match_id))
        match = self.matches[match_id]
        if match["status"] == "open":
            match["status"] = "closed"
        return {"success": True, "match": copy.deepcopy(match)}

    async def settle_match(self, match_id, *, home_goals, away_goals):
        self.calls.append(("settle", match_id, home_goals, away_goals))
        match = self.matches[match_id]
        match["status"] = "settled"
        match["score"] = {"homeGoals": home_goals, "awayGoals": away_goals}
        return {"success": True, "match": copy.deepcopy(match)}

    async def cancel_match(self, match_id, *, reason):
        self.calls.append(("cancel", match_id, reason))
        match = self.matches[match_id]
        match["status"] = "cancelled"
        match["cancelReason"] = reason
        return {"success": True, "match": copy.deepcopy(match)}


class EngineTestCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.storage = AiStorage(os.path.join(self._tmp.name, "ai.sqlite3"))
        self.config = AiConfig()
        self.config.leagues = ["eng.1"]
        self.clock_value = BASE.timestamp()
        self.source = FakeSource()
        self.backend = FakeBackend()
        self.engine = self._make_engine()

    async def asyncTearDown(self):
        self.storage.close()
        self._tmp.cleanup()

    def _make_engine(self, backend=None):
        return AiEngine(
            storage=self.storage,
            load_config=lambda: self.config,
            source=self.source,
            backend=backend or self.backend,
            now=lambda: self.clock_value,
            cache_enabled=False,
        )

    def advance(self, **kwargs):
        self.clock_value += timedelta(**kwargs).total_seconds()

    def actions(self, **kwargs):
        return self.storage.list_actions(**kwargs)["actions"]

    def events(self):
        return self.storage.list_events()["events"]


class CreationTests(EngineTestCase):
    async def test_creates_upcoming_match_with_odds(self):
        self.source.matches = [make_match("e1", starts_at=BASE + timedelta(hours=24))]
        summary = await self.engine.run_cycle("manual")
        self.assertEqual(summary["created"], 1)
        self.assertEqual(summary["errors"], 0)
        match = self.backend.find_by_ext("e1")
        self.assertIsNotNone(match)
        self.assertEqual(match["status"], "open")
        self.assertTrue(match["aiManaged"])
        self.assertEqual(match["competition"], "Premier League")
        self.assertTrue(match["markets"]["matchResult"]["enabled"])
        self.assertEqual(match["markets"]["matchResult"]["odds"]["home"], 1.8)
        self.assertEqual(match["markets"]["doubleChance"]["odds"]["homeOrDraw"], 1.2)
        self.assertEqual(match["markets"]["totals"]["line"], 2.5)
        actions = self.actions()
        self.assertEqual(actions[0]["action"], "create")
        self.assertEqual(actions[0]["status"], "ok")

    async def test_skips_without_complete_odds_only_once(self):
        incomplete = default_odds(draw=None)
        candidate = make_match("e1", starts_at=BASE + timedelta(hours=10))
        candidate.odds = incomplete
        self.source.matches = [candidate]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["created"], 0)
        self.assertEqual(summary["skipped"], 1)
        self.assertIsNone(self.backend.find_by_ext("e1"))
        actions = self.actions(action="skip")
        self.assertEqual(len(actions), 1)
        second = await self.engine.run_cycle()
        self.assertEqual(second["skipped"], 0)
        self.assertEqual(len(self.actions(action="skip")), 1)

    async def test_respects_window_and_kickoff(self):
        far = make_match("far", starts_at=BASE + timedelta(hours=100))
        started = make_match("started", starts_at=BASE - timedelta(minutes=5))
        self.source.matches = [far, started]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["created"], 0)
        self.assertEqual(self.backend.matches, {})

    async def test_caps_creations_per_cycle_then_continues(self):
        self.config.max_matches_per_cycle = 2
        self.config.max_managed_matches = 5
        self.source.matches = [
            make_match(f"e{i}", starts_at=BASE + timedelta(hours=5 + i))
            for i in range(3)
        ]
        first = await self.engine.run_cycle()
        self.assertEqual(first["created"], 2)
        self.assertEqual(first["skipped"], 1)
        second = await self.engine.run_cycle()
        self.assertEqual(second["created"], 1)
        self.assertEqual(len(self.backend.matches), 3)

    async def test_respects_max_managed_matches(self):
        self.config.max_matches_per_cycle = 2
        self.config.max_managed_matches = 2
        self.source.matches = [
            make_match(f"e{i}", starts_at=BASE + timedelta(hours=6 + i))
            for i in range(3)
        ]
        first = await self.engine.run_cycle()
        self.assertEqual(first["created"], 2)
        self.assertEqual(len(self.backend.matches), 2)
        second = await self.engine.run_cycle()
        self.assertEqual(second["created"], 0)
        self.assertEqual(len(self.backend.matches), 2)

    async def test_auto_create_disabled(self):
        self.config.auto_create = False
        self.source.matches = [make_match("e1")]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["created"], 0)
        self.assertEqual(self.backend.calls, [])

    async def test_dry_run_never_writes_to_backend(self):
        self.config.dry_run = True
        self.source.matches = [make_match("e1")]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["simulated"], 1)
        self.assertEqual(summary["created"], 0)
        self.assertEqual(self.backend.calls, [])
        self.assertEqual(self.backend.matches, {})
        actions = self.actions()
        self.assertEqual(actions[0]["status"], "simulated")
        second = await self.engine.run_cycle()
        self.assertEqual(second["simulated"], 0)
        self.assertEqual(len(self.actions()), 1)

    async def test_paused_or_disabled_does_nothing(self):
        self.source.matches = [make_match("e1")]
        self.config.paused = True
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["skippedReason"], "paused")
        self.assertEqual(self.source.calls, 0)
        self.assertEqual(self.backend.calls, [])
        self.config.paused = False
        self.config.enabled = False
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["skippedReason"], "disabled")


class ReconciliationTests(EngineTestCase):
    async def test_closes_match_before_kickoff(self):
        match = self.backend.seed("e1", starts_at=BASE + timedelta(seconds=60))
        self.source.matches = [make_match("e1", starts_at=BASE + timedelta(seconds=60))]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["closed"], 1)
        self.assertEqual(self.backend.matches[match["id"]]["status"], "closed")
        self.assertEqual(self.actions()[0]["action"], "close")
        self.assertEqual(self.actions()[0]["status"], "ok")

    async def test_auto_close_disabled_keeps_match_open(self):
        self.config.auto_close = False
        match = self.backend.seed("e1", starts_at=BASE + timedelta(seconds=30))
        self.source.matches = [make_match("e1", starts_at=BASE + timedelta(seconds=30))]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["closed"], 0)
        self.assertEqual(self.backend.matches[match["id"]]["status"], "open")

    async def test_refreshes_odds_only_when_changed(self):
        starts = BASE + timedelta(hours=10)
        match = self.backend.seed("e1", starts_at=starts)
        self.source.matches = [make_match("e1", starts_at=starts)]
        await self.engine.run_cycle()
        imports = [call for call in self.backend.calls if call[0] == "import"]
        self.assertEqual(imports, [])

        self.source.matches = [
            make_match("e1", starts_at=starts, odds=default_odds(home=2.05))
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["refreshed"], 1)
        self.assertEqual(
            self.backend.matches[match["id"]]["markets"]["matchResult"]["odds"]["home"],
            2.05,
        )
        self.assertEqual(self.actions()[0]["action"], "refresh")

    async def test_live_updates_events_and_no_action_when_unchanged(self):
        match = self.backend.seed(
            "e1", starts_at=BASE - timedelta(minutes=10), status="closed"
        )
        live = make_match(
            "e1",
            state=STATE_LIVE,
            starts_at=BASE - timedelta(minutes=10),
            home_goals=1,
            away_goals=0,
            minute=12,
            period="12'",
        )
        self.source.matches = [live]
        first = await self.engine.run_cycle()
        self.assertEqual(first["liveUpdated"], 1)
        stored = self.backend.matches[match["id"]]
        self.assertEqual(stored["status"], "live")
        self.assertEqual(stored["live"]["homeGoals"], 1)
        self.assertEqual(stored["live"]["minute"], 12)
        self.assertEqual([e["event"] for e in self.events()], ["kickoff"])
        self.assertEqual(len(self.actions(action="live")), 1)

        # Même score, minute différente : le score est poussé sans nouvelle action.
        live.minute = 18
        second = await self.engine.run_cycle()
        self.assertEqual(second["liveUpdated"], 1)
        self.assertEqual(self.backend.matches[match["id"]]["live"]["minute"], 18)
        self.assertEqual(len(self.actions(action="live")), 1)
        self.assertEqual([e["event"] for e in self.events()], ["kickoff"])

        live.home_goals = 2
        live.minute = 25
        third = await self.engine.run_cycle()
        self.assertEqual(third["liveUpdated"], 1)
        self.assertEqual(len(self.actions(action="live")), 2)
        events = [e["event"] for e in self.events()]
        self.assertEqual(events, ["goal", "kickoff"])

    async def test_auto_live_disabled_does_not_push_score(self):
        self.config.auto_live = False
        self.backend.seed("e1", starts_at=BASE - timedelta(minutes=10), status="closed")
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_LIVE,
                starts_at=BASE - timedelta(minutes=10),
                home_goals=1,
                away_goals=0,
                minute=12,
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["liveUpdated"], 0)
        self.assertFalse(any(call[0] == "live" for call in self.backend.calls))

    async def test_imports_new_live_match_with_betting_closed(self):
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_LIVE,
                starts_at=BASE - timedelta(minutes=5),
                home_goals=0,
                away_goals=1,
                minute=7,
                period="7'",
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["liveCreated"], 1)
        match = self.backend.find_by_ext("e1")
        self.assertEqual(match["status"], "live")
        self.assertEqual(match["live"]["awayGoals"], 1)
        for market in ("matchResult", "doubleChance", "totals"):
            self.assertFalse(match["markets"][market]["enabled"])
        actions = self.actions()
        self.assertEqual(actions[0]["action"], "create_live")
        self.assertEqual([e["event"] for e in self.events()], ["kickoff"])

    async def test_ignores_live_match_started_long_ago(self):
        self.config.live_create_window_minutes = 30
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_LIVE,
                starts_at=BASE - timedelta(minutes=60),
                home_goals=1,
                away_goals=0,
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["liveCreated"], 0)
        self.assertEqual(self.backend.matches, {})

    async def test_settles_finished_match(self):
        self.config.settle_delay_seconds = 0
        match = self.backend.seed(
            "e1", starts_at=BASE - timedelta(hours=2), status="live"
        )
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_FINISHED,
                starts_at=BASE - timedelta(hours=2),
                home_goals=2,
                away_goals=1,
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["settled"], 1)
        stored = self.backend.matches[match["id"]]
        self.assertEqual(stored["status"], "settled")
        self.assertEqual(stored["score"], {"homeGoals": 2, "awayGoals": 1})
        self.assertEqual(self.actions()[0]["action"], "settle")
        self.assertEqual([e["event"] for e in self.events()], ["full_time"])

    async def test_settle_delay_waits_before_settling(self):
        self.config.settle_delay_seconds = 120
        match = self.backend.seed(
            "e1", starts_at=BASE - timedelta(hours=2), status="live"
        )
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_FINISHED,
                starts_at=BASE - timedelta(hours=2),
                home_goals=1,
                away_goals=0,
            )
        ]
        first = await self.engine.run_cycle()
        self.assertEqual(first["settled"], 0)
        self.assertEqual(self.backend.matches[match["id"]]["status"], "live")
        actions = self.actions(action="settle")
        self.assertEqual(actions[0]["status"], "skipped")

        self.advance(seconds=121)
        second = await self.engine.run_cycle()
        self.assertEqual(second["settled"], 1)
        self.assertEqual(self.backend.matches[match["id"]]["status"], "settled")
        self.assertEqual(len(self.actions(action="settle", success="true")), 1)

    async def test_extra_time_without_lines_requires_manual_settlement(self):
        match = self.backend.seed(
            "e1", starts_at=BASE - timedelta(hours=3), status="live"
        )
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_FINISHED,
                starts_at=BASE - timedelta(hours=3),
                home_goals=3,
                away_goals=2,
                uncertain=True,
                regulation_score=None,
                detail="AET",
            )
        ]
        first = await self.engine.run_cycle()
        self.assertEqual(first["settled"], 0)
        self.assertEqual(first["skipped"], 1)
        self.assertEqual(self.backend.matches[match["id"]]["status"], "live")
        self.assertEqual(self.actions(action="settle")[0]["status"], "skipped")
        second = await self.engine.run_cycle()
        self.assertEqual(second["skipped"], 0)
        self.assertEqual(len(self.actions(action="settle")), 1)

    async def test_auto_settle_disabled(self):
        self.config.auto_settle = False
        self.config.settle_delay_seconds = 0
        match = self.backend.seed(
            "e1", starts_at=BASE - timedelta(hours=2), status="live"
        )
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_FINISHED,
                starts_at=BASE - timedelta(hours=2),
                home_goals=1,
                away_goals=0,
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["settled"], 0)
        self.assertEqual(self.backend.matches[match["id"]]["status"], "live")

    async def test_cancels_postponed_and_auto_cancel_disabled(self):
        match = self.backend.seed("e1", starts_at=BASE + timedelta(hours=3))
        self.source.matches = [
            make_match(
                "e1",
                state=STATE_POSTPONED,
                starts_at=BASE + timedelta(hours=3),
                odds=SourceOdds(),
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["cancelled"], 1)
        stored = self.backend.matches[match["id"]]
        self.assertEqual(stored["status"], "cancelled")
        self.assertIn("reporté", stored["cancelReason"])
        self.assertEqual(self.actions()[0]["action"], "cancel")
        self.assertEqual([e["event"] for e in self.events()], ["postponed"])

        self.config.auto_cancel = False
        other = self.backend.seed("e2", starts_at=BASE + timedelta(hours=4))
        self.source.matches = [
            make_match(
                "e2",
                state=STATE_CANCELLED,
                starts_at=BASE + timedelta(hours=4),
                odds=SourceOdds(),
            )
        ]
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["cancelled"], 0)
        self.assertEqual(self.backend.matches[other["id"]]["status"], "open")

    async def test_manual_matches_are_never_touched(self):
        manual = self.backend.seed(
            "manual-1",
            starts_at=BASE + timedelta(seconds=30),
            ai_managed=False,
            source=None,
            external=False,
        )
        self.source.matches = []
        summary = await self.engine.run_cycle()
        self.assertEqual(summary["managedMatches"], 0)
        self.assertEqual(self.backend.calls, [])
        self.assertEqual(self.backend.matches[manual["id"]]["status"], "open")

    async def test_source_failure_is_logged_once_and_cycle_survives(self):
        self.source.fail_leagues = {"eng.1"}
        summary = await self.engine.run_cycle()
        self.assertGreaterEqual(summary["sourceErrors"], 1)
        self.assertEqual(summary["errors"], 0)
        source_actions = self.actions(action="source_error")
        self.assertEqual(len(source_actions), 1)
        self.assertEqual(source_actions[0]["status"], "error")
        await self.engine.run_cycle()
        self.assertEqual(len(self.actions(action="source_error")), 1)

    async def test_backend_failure_marks_status_and_logs_error(self):
        class FailingBackend(FakeBackend):
            async def list_matches(self, **kwargs):
                raise BackendError("Backend en panne", code="ai_error", status=502)

        engine = self._make_engine(backend=FailingBackend())
        summary = await engine.run_cycle()
        self.assertEqual(summary["errors"], 1)
        status = engine.status(self.config)
        self.assertFalse(status["backend"]["ok"])
        self.assertIn("Backend en panne", status["lastError"])
        errors = self.actions(action="error")
        self.assertEqual(errors[0]["status"], "error")


if __name__ == "__main__":
    unittest.main()
