"""Moteur autonome du service IA.

Un cycle lit les matchs réels des compétitions suivies (ESPN), les confronte
aux matchs gérés par l'IA dans le backend WinnerLife, puis :

1. crée les matchs à venir (fenêtre configurée, cotes complètes si exigées) ;
2. importe un match déjà en direct s'il vient de commencer ;
3. clôture les paris avant le coup d'envoi ;
4. pousse le score et la minute des matchs en direct ;
5. règle les matchs terminés au score des 90 minutes ;
6. annule les matchs reportés ou annulés par la source.

Garde-fous : interrupteurs par automatisme, mode simulation (`dry_run`),
plafonds (matchs par cycle, matchs gérés, fenêtre horaire), cotes bornées et
marge maximale de la source, journal d'actions et d'événements. Toutes les
écritures passent par le backend, jamais directement dans les soldes.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from .backend import BackendClient, BackendError
from .config import ALLOWED_LEAGUES, AiConfig
from .espn import (
    STATE_CANCELLED,
    STATE_DELAYED,
    STATE_FINISHED,
    STATE_LIVE,
    STATE_POSTPONED,
    STATE_PRE,
    EspnClient,
    SourceError,
    SourceMatch,
)
from .storage import AiStorage

SOURCE_NAME = "espn"


def _iso_now(now: float) -> str:
    return datetime.fromtimestamp(now, tz=timezone.utc).isoformat()


def _iso_dt(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _round_odds(value: float | None) -> float | None:
    return None if value is None else round(float(value), 3)


class AiEngine:
    def __init__(
        self,
        *,
        storage: AiStorage,
        load_config: Callable[[], AiConfig],
        source: EspnClient | None = None,
        backend: BackendClient | None = None,
        now: Callable[[], float] | None = None,
        cache_enabled: bool = True,
    ) -> None:
        self.storage = storage
        self.load_config = load_config
        self.source = source or EspnClient()
        self.backend = backend or BackendClient()
        self._now = now or time.time
        self._cache_enabled = cache_enabled
        self._cache: dict[tuple[str, str], tuple[float, list[SourceMatch]]] = {}
        self._source_error_seen: set[str] = set()
        self._lock = asyncio.Lock()
        self._wake = asyncio.Event()
        self._stopping = False
        self._task: asyncio.Task | None = None
        self._current: asyncio.Task | None = None
        self._status: dict[str, Any] = {
            "lastScanAt": None,
            "lastCycle": None,
            "backend": {"ok": None, "checkedAt": None, "error": None},
        }
        saved = self.storage.get_kv("runtime_status")
        if isinstance(saved, dict):
            self._status.update(saved)

    # --- Cycle de vie ------------------------------------------------------

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stopping = False
        self._task = asyncio.create_task(self._loop(), name="ai-autonomous-loop")

    async def stop(self) -> None:
        self._stopping = True
        self._wake.set()
        if self._current and not self._current.done():
            self._current.cancel()
            try:
                await self._current
            except (asyncio.CancelledError, Exception):
                pass
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
            self._task = None

    def wake(self) -> None:
        """Réveille la boucle (reprise ou changement d'intervalle)."""
        self._wake.set()

    async def _loop(self) -> None:
        # Petit délai initial pour laisser le backend démarrer.
        try:
            await asyncio.wait_for(self._wake.wait(), timeout=3.0)
        except asyncio.TimeoutError:
            pass
        self._wake.clear()
        while not self._stopping:
            config = self.load_config()
            if config.enabled and not config.paused:
                try:
                    await self.run_cycle(trigger="auto")
                except asyncio.CancelledError:
                    raise
                except Exception as error:  # pragma: no cover - garde-fou
                    self._set_last_error(f"Erreur interne du cycle : {error}")
            interval = max(10, int(self.load_config().scan_interval_seconds))
            self._wake.clear()
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()

    def request_cycle(self, trigger: str = "manual") -> bool:
        """Lance un cycle en tâche de fond ; False si un cycle tourne déjà."""
        if self._lock.locked():
            return False
        self._current = asyncio.create_task(
            self.run_cycle(trigger=trigger), name=f"ai-cycle-{trigger}"
        )
        return True

    @property
    def busy(self) -> bool:
        return self._lock.locked()

    def _set_last_error(self, message: str | None) -> None:
        self._status["lastError"] = message
        self._persist_status()

    def _persist_status(self) -> None:
        self.storage.set_kv("runtime_status", self._status)

    # --- Lecture d'état ----------------------------------------------------

    def status(self, config: AiConfig | None = None) -> dict[str, Any]:
        config = config or self.load_config()
        last_cycle = self._status.get("lastCycle")
        last_scan = self._status.get("lastScanAt")
        next_scan_at = None
        if config.enabled and not config.paused:
            base = _parse_iso(last_scan)
            if base is not None:
                next_scan_at = _iso_dt(
                    base + timedelta(seconds=int(config.scan_interval_seconds))
                )
        return {
            "success": True,
            "version": config.VERSION,
            "enabled": config.enabled,
            "paused": config.paused,
            "dryRun": config.dry_run,
            "active": config.enabled and not config.paused,
            "running": self.busy,
            "scanIntervalSeconds": config.scan_interval_seconds,
            "lastScanAt": last_scan,
            "nextScanAt": next_scan_at,
            "lastError": self._status.get("lastError"),
            "lastCycle": last_cycle,
            "backend": self._status.get("backend"),
            "leagues": [
                {"id": slug, "label": ALLOWED_LEAGUES[slug]}
                for slug in config.leagues
                if slug in ALLOWED_LEAGUES
            ],
        }

    # --- Source ------------------------------------------------------------

    async def _fetch_day(
        self, league: str, day: datetime, config: AiConfig, now: float, is_today: bool
    ) -> list[SourceMatch]:
        cache_key = (league, day.strftime("%Y%m%d"))
        ttl = (
            config.source_cache_seconds if is_today else config.future_cache_seconds
        )
        cached = self._cache.get(cache_key) if self._cache_enabled else None
        if cached and cached[0] + ttl > now:
            return cached[1]
        try:
            matches = await self.source.fetch_league(
                league,
                day=day,
                margin_percent=config.odds_margin_percent,
                max_overround=config.max_overround,
                min_odds=config.min_odds,
                max_odds=config.max_odds,
            )
        except SourceError as error:
            if league not in self._source_error_seen:
                self._source_error_seen.add(league)
                self.storage.log_action(
                    "source_error",
                    "error",
                    str(error),
                    league=league,
                )
            raise
        self._source_error_seen.discard(league)
        if self._cache_enabled:
            self._cache[cache_key] = (now, matches)
        return matches

    async def _collect_source(
        self, config: AiConfig, now: float
    ) -> tuple[dict[str, SourceMatch], int]:
        today = datetime.fromtimestamp(now, tz=timezone.utc).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        window_days = max(1, math.ceil(config.prematch_window_hours / 24))
        # La veille couvre les matchs qui se terminent après minuit UTC.
        days = [today + timedelta(days=offset) for offset in range(-1, window_days + 1)]
        semaphore = asyncio.Semaphore(6)

        async def run(league: str, day: datetime) -> tuple[str, datetime, Any]:
            async with semaphore:
                try:
                    result = await self._fetch_day(
                        league, day, config, now, is_today=(day == today)
                    )
                    return league, day, result
                except SourceError as error:
                    return league, day, error

        jobs = [
            run(league, day)
            for league in config.leagues
            if league in ALLOWED_LEAGUES
            for day in days
        ]
        results = await asyncio.gather(*jobs, return_exceptions=True)

        by_external: dict[str, SourceMatch] = {}
        error_count = 0
        rank = {
            STATE_PRE: 0,
            STATE_DELAYED: 0,
            STATE_POSTPONED: 1,
            STATE_CANCELLED: 1,
            STATE_LIVE: 2,
            STATE_FINISHED: 3,
        }
        for item in results:
            if isinstance(item, Exception):
                error_count += 1
                continue
            _league, _day, matches = item
            if isinstance(matches, Exception):
                error_count += 1
                continue
            for match in matches:
                existing = by_external.get(match.external_id)
                if existing is None or rank.get(match.state, 0) >= rank.get(
                    existing.state, 0
                ):
                    by_external[match.external_id] = match
        return by_external, error_count

    # --- Construction des écritures ----------------------------------------

    def _pre_import_payload(
        self, match: SourceMatch, config: AiConfig
    ) -> dict[str, Any] | None:
        """Charge d'import d'un match à venir, ou None si cotes incomplètes.

        Football : 1X2 exigé, double chance, remis à zéro (dérivé du 1X2),
        handicap et total de buts activés lorsque complets. Basket / football
        américain : résultat à deux issues exigé, puis handicap (spread) et
        total de points lorsqu'ils sont disponibles.
        """
        odds = match.odds
        sport = match.sport or "football"
        two_way = sport != "football"
        if not odds.complete_match_result(two_way=two_way):
            return None
        if two_way:
            required = (odds.home, odds.away)
        else:
            required = (odds.home, odds.draw, odds.away)
        if any(
            value is None or value < config.min_odds or value > config.max_odds
            for value in required
        ):
            return None

        def within_bounds(*values: float | None) -> bool:
            return all(
                value is not None
                and config.min_odds <= value <= config.max_odds
                for value in values
            )

        double_complete = (
            not two_way
            and None
            not in (
                odds.home_or_draw,
                odds.home_or_away,
                odds.draw_or_away,
            )
            and within_bounds(
                odds.home_or_draw, odds.home_or_away, odds.draw_or_away
            )
        )
        draw_no_bet_complete = (
            not two_way
            and odds.complete_draw_no_bet()
            and within_bounds(odds.draw_no_bet_home, odds.draw_no_bet_away)
        )
        handicap_complete = odds.complete_handicap() and within_bounds(
            odds.handicap_home, odds.handicap_away
        )
        totals_complete = (
            odds.over is not None
            and odds.under is not None
            and odds.totals_line is not None
            and within_bounds(odds.over, odds.under)
        )

        payload_odds: dict[str, Any] = {
            "home": _round_odds(odds.home),
            "away": _round_odds(odds.away),
        }
        if not two_way:
            payload_odds["draw"] = _round_odds(odds.draw)
        if double_complete:
            payload_odds.update(
                {
                    "homeOrDraw": _round_odds(odds.home_or_draw),
                    "homeOrAway": _round_odds(odds.home_or_away),
                    "drawOrAway": _round_odds(odds.draw_or_away),
                }
            )
        if draw_no_bet_complete:
            payload_odds.update(
                {
                    "drawNoBetHome": _round_odds(odds.draw_no_bet_home),
                    "drawNoBetAway": _round_odds(odds.draw_no_bet_away),
                }
            )
        if handicap_complete:
            payload_odds.update(
                {
                    "handicapHome": _round_odds(odds.handicap_home),
                    "handicapAway": _round_odds(odds.handicap_away),
                }
            )
        if totals_complete:
            payload_odds.update(
                {"over": _round_odds(odds.over), "under": _round_odds(odds.under)}
            )
        payload: dict[str, Any] = {
            "source": SOURCE_NAME,
            "externalId": match.external_id,
            "aiManaged": True,
            "sport": sport,
            "homeTeam": match.home_team,
            "awayTeam": match.away_team,
            "competition": match.league_label,
            "startsAt": _iso_dt(match.starts_at),
            "markets": {
                "matchResult": True,
                "doubleChance": bool(double_complete),
                "totals": bool(totals_complete),
                "handicap": bool(handicap_complete),
                "drawNoBet": bool(draw_no_bet_complete),
            },
            "odds": payload_odds,
        }
        if totals_complete:
            payload["totalsLine"] = odds.totals_line
        if handicap_complete:
            payload["handicapLine"] = odds.handicap_line
        return payload

    def _live_import_payload(self, match: SourceMatch) -> dict[str, Any] | None:
        score = match.score
        if score is None:
            return None
        payload: dict[str, Any] = {
            "source": SOURCE_NAME,
            "externalId": match.external_id,
            "aiManaged": True,
            "sport": match.sport or "football",
            "homeTeam": match.home_team,
            "awayTeam": match.away_team,
            "competition": match.league_label,
            "startsAt": _iso_dt(match.starts_at),
            "markets": {
                "matchResult": False,
                "doubleChance": False,
                "totals": False,
                "handicap": False,
                "drawNoBet": False,
            },
            "live": {
                "homeGoals": score[0],
                "awayGoals": score[1],
                "minute": match.minute,
                "period": match.period,
            },
        }
        return payload

    def _needs_refresh(
        self, existing: dict[str, Any], payload: dict[str, Any]
    ) -> bool:
        if (existing.get("sport") or "football") != (
            payload.get("sport") or "football"
        ):
            return True
        if existing.get("homeTeam") != payload.get("homeTeam"):
            return True
        if existing.get("awayTeam") != payload.get("awayTeam"):
            return True
        if (existing.get("competition") or "") != (payload.get("competition") or ""):
            return True
        old_start = _parse_iso(existing.get("startsAt"))
        new_start = _parse_iso(payload.get("startsAt"))
        if old_start and new_start and abs((old_start - new_start).total_seconds()) > 60:
            return True
        markets = existing.get("markets") or {}
        wanted = payload.get("markets") or {}
        for key in (
            "matchResult",
            "doubleChance",
            "totals",
            "handicap",
            "drawNoBet",
        ):
            if bool((markets.get(key) or {}).get("enabled")) != bool(wanted.get(key)):
                return True
        new_odds = payload.get("odds") or {}
        for market_key, market_odds_key, payload_key in (
            ("matchResult", "home", "home"),
            ("matchResult", "draw", "draw"),
            ("matchResult", "away", "away"),
            ("doubleChance", "homeOrDraw", "homeOrDraw"),
            ("doubleChance", "homeOrAway", "homeOrAway"),
            ("doubleChance", "drawOrAway", "drawOrAway"),
            ("totals", "over", "over"),
            ("totals", "under", "under"),
            ("handicap", "home", "handicapHome"),
            ("handicap", "away", "handicapAway"),
            ("drawNoBet", "home", "drawNoBetHome"),
            ("drawNoBet", "away", "drawNoBetAway"),
        ):
            current = ((markets.get(market_key) or {}).get("odds") or {}).get(
                market_odds_key
            )
            target = new_odds.get(payload_key)
            if target is None:
                continue
            if current is None or abs(float(current) - float(target)) > 0.011:
                return True
        line_checks = (
            ("totals", "totalsLine"),
            ("handicap", "handicapLine"),
        )
        for market_key, payload_key in line_checks:
            target_line = payload.get(payload_key)
            if target_line is None:
                continue
            current_line = (markets.get(market_key) or {}).get("line")
            if current_line is None or abs(float(current_line) - float(target_line)) > 0.001:
                return True
        return False

    # --- Journalisation ----------------------------------------------------

    def _once(self, key: str) -> bool:
        """Retourne True la première fois pour une clé (anti-spam)."""
        full = f"once:{key}"
        if self.storage.get_kv(full):
            return False
        self.storage.set_kv(full, True)
        return True

    def _clear_once(self, key: str) -> None:
        self.storage.delete_kv(f"once:{key}")

    def _action(
        self,
        action: str,
        status: str,
        message: str,
        *,
        match: SourceMatch | dict[str, Any] | None = None,
        external_id: str | None = None,
        league: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        if isinstance(match, SourceMatch):
            external_id = match.external_id
            league = match.league
        elif isinstance(match, dict):
            external_id = match.get("externalId") or external_id
        self.storage.log_action(
            action,
            status,
            message,
            match_key=external_id,
            external_id=external_id,
            league=league,
            details=details,
        )

    def _event(
        self,
        event: str,
        message: str,
        match: SourceMatch,
        details: dict[str, Any] | None = None,
    ) -> None:
        self.storage.log_event(
            event,
            message,
            match_key=match.external_id,
            external_id=match.external_id,
            league=match.league_label,
            home_team=match.home_team,
            away_team=match.away_team,
            details=details,
        )

    # --- Cycle -------------------------------------------------------------

    async def run_cycle(self, trigger: str = "auto") -> dict[str, Any]:
        async with self._lock:
            started = self._now()
            summary: dict[str, Any] = {
                "trigger": trigger,
                "startedAt": _iso_now(started),
                "finishedAt": None,
                "durationMs": None,
                "created": 0,
                "liveCreated": 0,
                "refreshed": 0,
                "closed": 0,
                "liveUpdated": 0,
                "settled": 0,
                "cancelled": 0,
                "skipped": 0,
                "errors": 0,
                "simulated": 0,
                "sourceMatches": 0,
                "managedMatches": 0,
                "dryRun": False,
            }
            config = self.load_config()
            summary["dryRun"] = config.dry_run
            if not config.enabled:
                summary["skippedReason"] = "disabled"
                return self._finish_cycle(summary, started)
            if config.paused:
                summary["skippedReason"] = "paused"
                return self._finish_cycle(summary, started)
            if not self.backend.base_url:
                self._set_last_error("BACKEND_URL n'est pas configuré")
                summary["errors"] += 1
                summary["skippedReason"] = "backend_missing"
                return self._finish_cycle(summary, started)

            try:
                await self._run_cycle_inner(config, summary, started)
                self._status["backend"] = {
                    "ok": True,
                    "checkedAt": _iso_now(self._now()),
                    "error": None,
                }
                self._status["lastError"] = None
            except BackendError as error:
                summary["errors"] += 1
                message = f"Backend : {error.message}"
                self._status["backend"] = {
                    "ok": False,
                    "checkedAt": _iso_now(self._now()),
                    "error": message,
                }
                self._status["lastError"] = message
                self._action("error", "error", message)
            except Exception as error:  # pragma: no cover - garde-fou
                summary["errors"] += 1
                message = f"Erreur du cycle IA : {error}"
                self._status["lastError"] = message
                self._action("error", "error", message)
            return self._finish_cycle(summary, started)

    def _finish_cycle(self, summary: dict[str, Any], started: float) -> dict[str, Any]:
        finished = self._now()
        summary["finishedAt"] = _iso_now(finished)
        summary["durationMs"] = int(max(0.0, finished - started) * 1000)
        if not summary.get("skippedReason"):
            self._status["lastScanAt"] = summary["startedAt"]
            self._status["lastCycle"] = summary
            self._persist_status()
        return {"success": True, **summary}

    async def _run_cycle_inner(
        self, config: AiConfig, summary: dict[str, Any], now: float
    ) -> None:
        source_by_ext, source_errors = await self._collect_source(config, now)
        summary["sourceMatches"] = len(source_by_ext)
        summary["sourceErrors"] = source_errors

        upcoming = await self.backend.list_matches(status="upcoming", limit=100)
        live = await self.backend.list_matches(status="live", limit=100)
        managed = [
            match
            for match in [*upcoming, *live]
            if match.get("aiManaged")
            and match.get("source") == SOURCE_NAME
            and match.get("externalId")
        ]
        # Dédoublonne par identifiant externe (les listes ne se recoupent pas).
        managed_by_ext = {str(match["externalId"]): match for match in managed}
        summary["managedMatches"] = len(managed_by_ext)

        now_dt = datetime.fromtimestamp(now, tz=timezone.utc)
        creators_budget = {
            "cycle": 0,
            "active": len(managed_by_ext),
        }

        # 1) Matchs déjà gérés par l'IA.
        for external_id, match in list(managed_by_ext.items()):
            if self._stopping:
                break
            source_match = source_by_ext.get(external_id)
            await self._reconcile_existing(
                match, source_match, config, summary, now_dt, now
            )

        # 2) Nouveaux matchs détectés dans la source.
        for external_id, source_match in sorted(
            source_by_ext.items(), key=lambda item: item[1].starts_at
        ):
            if self._stopping:
                break
            if external_id in managed_by_ext:
                continue
            await self._create_new(
                source_match, config, summary, now_dt, now, creators_budget
            )

    # --- Réconciliation des matchs gérés ----------------------------------

    async def _reconcile_existing(
        self,
        match: dict[str, Any],
        source_match: SourceMatch | None,
        config: AiConfig,
        summary: dict[str, Any],
        now_dt: datetime,
        now: float,
    ) -> None:
        match_id = str(match.get("id") or "")
        external_id = str(match.get("externalId") or "")
        if source_match is None:
            # Source muette : on clôture au coup d'envoi si nécessaire.
            if config.auto_close:
                await self._maybe_close(match, config, summary, now_dt)
            return

        state = source_match.state
        if state == STATE_PRE:
            if config.auto_close:
                await self._maybe_close(match, config, summary, now_dt)
            if (
                match.get("status") == "open"
                and config.auto_create
                and self._within_window(source_match, config, now_dt)
            ):
                await self._refresh_match(match, source_match, config, summary)
            return

        if state == STATE_LIVE:
            await self._push_live(match, source_match, config, summary)
            return

        if state == STATE_FINISHED:
            await self._settle(match_id, match, source_match, config, summary)
            return

        if state in (STATE_POSTPONED, STATE_CANCELLED):
            await self._cancel(source_match, match, config, summary)

    def _within_window(
        self, match: SourceMatch, config: AiConfig, now_dt: datetime
    ) -> bool:
        delta = match.starts_at - now_dt
        return timedelta(0) < delta <= timedelta(
            hours=config.prematch_window_hours
        )

    async def _maybe_close(
        self,
        match: dict[str, Any],
        config: AiConfig,
        summary: dict[str, Any],
        now_dt: datetime,
    ) -> None:
        if match.get("status") != "open":
            return
        starts_at = _parse_iso(match.get("startsAt"))
        if starts_at is None:
            return
        if starts_at > now_dt + timedelta(seconds=config.close_before_seconds):
            return
        external_id = str(match.get("externalId") or "")
        message = "Clôture des paris avant le coup d'envoi"
        if config.dry_run:
            summary["simulated"] += 1
            if self._once(f"close:{external_id}"):
                self._action(
                    "close",
                    "simulated",
                    f"[Simulation] {message}",
                    external_id=external_id,
                )
            return
        try:
            await self.backend.close_match(str(match.get("id")))
        except BackendError as error:
            summary["errors"] += 1
            self._action(
                "close",
                "error",
                f"Échec de clôture : {error.message}",
                external_id=external_id,
            )
            return
        summary["closed"] += 1
        self._action("close", "ok", message, external_id=external_id)
        self._clear_once(f"close:{external_id}")

    async def _refresh_match(
        self,
        match: dict[str, Any],
        source_match: SourceMatch,
        config: AiConfig,
        summary: dict[str, Any],
    ) -> None:
        payload = self._pre_import_payload(source_match, config)
        external_id = source_match.external_id
        if payload is None:
            if config.require_odds and self._once(f"odds:{external_id}"):
                self._action(
                    "skip",
                    "skipped",
                    "Cotes complètes indisponibles : mise à jour ignorée",
                    match=source_match,
                )
            return
        if not self._needs_refresh(match, payload):
            return
        message = "Actualisation des équipes, de l'horaire ou des cotes"
        if config.dry_run:
            summary["simulated"] += 1
            if self._once(f"refresh:{external_id}"):
                self._action(
                    "refresh",
                    "simulated",
                    f"[Simulation] {message}",
                    match=source_match,
                    details={"odds": payload.get("odds")},
                )
            return
        try:
            await self.backend.import_match(payload)
        except BackendError as error:
            summary["errors"] += 1
            self._action(
                "refresh",
                "error",
                f"Échec d'actualisation : {error.message}",
                match=source_match,
            )
            return
        summary["refreshed"] += 1
        self._action(
            "refresh",
            "ok",
            message,
            match=source_match,
            details={"odds": payload.get("odds")},
        )
        self._clear_once(f"refresh:{external_id}")

    async def _push_live(
        self,
        match: dict[str, Any],
        source_match: SourceMatch,
        config: AiConfig,
        summary: dict[str, Any],
    ) -> None:
        if not config.auto_live:
            return
        score = source_match.score
        external_id = source_match.external_id
        if score is None:
            if self._once(f"live_score:{external_id}"):
                self._action(
                    "skip",
                    "skipped",
                    "Score en direct indisponible dans la source",
                    match=source_match,
                )
            return
        previous = match.get("live")
        first_live = not previous
        previous_score = (
            (previous.get("homeGoals"), previous.get("awayGoals"))
            if isinstance(previous, dict)
            else None
        )
        scored = previous_score != score
        period = (source_match.period or "")[:20] or None
        live_payload = {
            "homeGoals": score[0],
            "awayGoals": score[1],
            "minute": source_match.minute,
            "period": period,
        }
        if config.dry_run:
            if first_live or scored:
                summary["simulated"] += 1
                key = f"live:{external_id}:{score[0]}-{score[1]}"
                if self._once(key):
                    self._action(
                        "live",
                        "simulated",
                        f"[Simulation] Score en direct {source_match.home_team} "
                        f"{score[0]}-{score[1]} {source_match.away_team}",
                        match=source_match,
                        details=live_payload,
                    )
            return
        if first_live:
            self._event(
                "kickoff",
                "Coup d'envoi détecté",
                source_match,
                details={"score": list(score), "minute": source_match.minute},
            )
        elif scored:
            self._event(
                "goal",
                "But détecté",
                source_match,
                details={
                    "score": list(score),
                    "previous": list(previous_score or ()),
                    "minute": source_match.minute,
                },
            )
        try:
            await self.backend.set_live(
                str(match.get("id")),
                home_goals=score[0],
                away_goals=score[1],
                minute=source_match.minute,
                period=period,
            )
        except BackendError as error:
            summary["errors"] += 1
            self._action(
                "live",
                "error",
                f"Échec de mise à jour du direct : {error.message}",
                match=source_match,
            )
            return
        summary["liveUpdated"] += 1
        if first_live or scored:
            self._action(
                "live",
                "ok",
                f"Direct {score[0]}-{score[1]}"
                + (f" ({source_match.minute}')" if source_match.minute is not None else ""),
                match=source_match,
                details=live_payload,
            )
            self._clear_once(f"live_score:{external_id}")

    async def _settle(
        self,
        cache_key: str,
        match: dict[str, Any],
        source_match: SourceMatch,
        config: AiConfig,
        summary: dict[str, Any],
    ) -> None:
        if not config.auto_settle:
            return
        external_id = source_match.external_id
        if source_match.regulation_score is None or source_match.settlement_uncertain:
            if self._once(f"settle_manual:{external_id}"):
                summary["skipped"] += 1
                self._action(
                    "settle",
                    "skipped",
                    "Règlement manuel requis : score des 90 minutes "
                    "indisponible (prolongations ou données incomplètes)",
                    match=source_match,
                )
            return
        home_goals, away_goals = source_match.regulation_score
        # Délai de grâce : la source peut encore corriger le score final.
        delay = int(config.settle_delay_seconds)
        seen_key = f"post_seen:{external_id}"
        seen_at = self.storage.get_kv(seen_key)
        if not isinstance(seen_at, (int, float)):
            seen_at = self._now()
            self.storage.set_kv(seen_key, seen_at)
        if delay > 0 and self._now() - float(seen_at) < delay:
            if self._once(f"settle_wait:{external_id}"):
                self._action(
                    "settle",
                    "skipped",
                    "Match terminé : règlement différé (délai de vérification)",
                    match=source_match,
                    details={"score": [home_goals, away_goals]},
                )
            return
        message = (
            f"Règlement {source_match.home_team} {home_goals}-{away_goals} "
            f"{source_match.away_team}"
        )
        if config.dry_run:
            key = f"settle:{external_id}:{home_goals}-{away_goals}"
            if self._once(key):
                summary["simulated"] += 1
                self._action(
                    "settle",
                    "simulated",
                    f"[Simulation] {message}",
                    match=source_match,
                    details={"score": [home_goals, away_goals]},
                )
            return
        try:
            await self.backend.settle_match(
                str(match.get("id")),
                home_goals=home_goals,
                away_goals=away_goals,
            )
        except BackendError as error:
            summary["errors"] += 1
            self._action(
                "settle",
                "error",
                f"Échec du règlement : {error.message}",
                match=source_match,
            )
            return
        self._event(
            "full_time",
            f"Match terminé {home_goals}-{away_goals}",
            source_match,
            details={"score": [home_goals, away_goals]},
        )
        summary["settled"] += 1
        self._action(
            "settle",
            "ok",
            message,
            match=source_match,
            details={"score": [home_goals, away_goals]},
        )
        for key in (f"settle_wait:{external_id}", f"settle_manual:{external_id}"):
            self._clear_once(key)

    async def _cancel(
        self,
        source_match: SourceMatch,
        match: dict[str, Any],
        config: AiConfig,
        summary: dict[str, Any],
    ) -> None:
        if not config.auto_cancel:
            return
        external_id = source_match.external_id
        postponed = source_match.state == STATE_POSTPONED
        reason = (
            "Match reporté ou suspendu (source ESPN)"
            if postponed
            else "Match annulé (source ESPN)"
        )
        message = (
            "Annulation : match reporté ou suspendu"
            if postponed
            else "Annulation : match annulé par la source"
        )
        if config.dry_run:
            if self._once(f"cancel:{external_id}"):
                summary["simulated"] += 1
                self._action(
                    "cancel",
                    "simulated",
                    f"[Simulation] {message}",
                    match=source_match,
                )
            return
        try:
            await self.backend.cancel_match(str(match.get("id")), reason=reason)
        except BackendError as error:
            summary["errors"] += 1
            self._action(
                "cancel",
                "error",
                f"Échec d'annulation : {error.message}",
                match=source_match,
            )
            return
        summary["cancelled"] += 1
        self._event(
            "postponed" if postponed else "cancelled",
            "Match reporté ou suspendu" if postponed else "Match annulé",
            source_match,
        )
        self._action("cancel", "ok", message, match=source_match)

    # --- Création des nouveaux matchs --------------------------------------

    async def _create_new(
        self,
        source_match: SourceMatch,
        config: AiConfig,
        summary: dict[str, Any],
        now_dt: datetime,
        now: float,
        budget: dict[str, int],
    ) -> None:
        state = source_match.state
        external_id = source_match.external_id

        if state == STATE_PRE:
            if not config.auto_create:
                return
            if source_match.starts_at <= now_dt:
                return
            if not self._within_window(source_match, config, now_dt):
                return
            payload = self._pre_import_payload(source_match, config)
            if payload is None:
                if config.require_odds and self._once(f"odds:{external_id}"):
                    summary["skipped"] += 1
                    self._action(
                        "skip",
                        "skipped",
                        "Cotes complètes indisponibles : match non créé",
                        match=source_match,
                    )
                return
            if not self._budget_ok(config, budget):
                if self._once(f"cap:{external_id}"):
                    summary["skipped"] += 1
                    self._action(
                        "skip",
                        "skipped",
                        "Plafond de matchs gérés atteint : création différée",
                        match=source_match,
                    )
                return
            action = "create"
            message = "Création du match à venir et de ses cotes"
            details = {"startsAt": payload["startsAt"], "odds": payload.get("odds")}
        elif state == STATE_LIVE:
            if not config.auto_create_live:
                return
            started_ago = (now_dt - source_match.starts_at).total_seconds()
            if started_ago > config.live_create_window_minutes * 60:
                return
            payload = self._live_import_payload(source_match)
            if payload is None:
                return
            if not self._budget_ok(config, budget):
                if self._once(f"cap:{external_id}"):
                    summary["skipped"] += 1
                    self._action(
                        "skip",
                        "skipped",
                        "Plafond de matchs gérés atteint : direct non importé",
                        match=source_match,
                    )
                return
            action = "create_live"
            message = (
                f"Import du match en direct {source_match.home_team} "
                f"{payload['live']['homeGoals']}-{payload['live']['awayGoals']} "
                f"{source_match.away_team} (paris fermés)"
            )
            details = {"startsAt": payload["startsAt"], "live": payload["live"]}
        else:
            return

        if config.dry_run:
            key = f"{action}:{external_id}"
            if self._once(key):
                summary["simulated"] += 1
                self._action(
                    action,
                    "simulated",
                    f"[Simulation] {message}",
                    match=source_match,
                    details=details,
                )
            return
        try:
            result = await self.backend.import_match(payload)
        except BackendError as error:
            summary["errors"] += 1
            self._action(
                action,
                "error",
                f"Échec de création : {error.message}",
                match=source_match,
            )
            return
        budget["cycle"] += 1
        budget["active"] += 1
        if action == "create_live":
            summary["liveCreated"] += 1
            self._event(
                "kickoff",
                "Match importé en direct",
                source_match,
                details={"score": list(payload["live"].values())[:2]},
            )
        else:
            summary["created"] += 1
        self._action(
            action,
            "ok",
            message,
            match=source_match,
            details={
                **details,
                "matchId": (result.get("match") or {}).get("id"),
                "created": result.get("created"),
            },
        )
        for key in (f"odds:{external_id}", f"cap:{external_id}", f"{action}:{external_id}"):
            self._clear_once(key)

    def _budget_ok(self, config: AiConfig, budget: dict[str, int]) -> bool:
        if budget["cycle"] >= config.max_matches_per_cycle:
            return False
        if budget["active"] >= config.max_managed_matches:
            return False
        return True
