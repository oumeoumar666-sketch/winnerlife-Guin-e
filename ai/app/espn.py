"""Lecture des matchs réels depuis l'API publique ESPN.

Aucune clé n'est nécessaire, mais l'API refuse les requêtes sans User-Agent
de navigateur. Ce module ne fait aucun calcul d'argent : il produit des
instantanés de match (équipes, horaire, état, score, cotes décimales) que le
moteur transmet ensuite au backend WinnerLife, seule autorité sur les paris.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import httpx

ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer"
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# États normalisés utilisés par le moteur.
STATE_PRE = "pre"
STATE_LIVE = "live"
STATE_FINISHED = "finished"
STATE_POSTPONED = "postponed"
STATE_CANCELLED = "cancelled"
STATE_DELAYED = "delayed"


class SourceError(RuntimeError):
    """Source indisponible ou réponse illisible."""


@dataclass
class SourceOdds:
    home: float | None = None
    draw: float | None = None
    away: float | None = None
    home_or_draw: float | None = None
    home_or_away: float | None = None
    draw_or_away: float | None = None
    over: float | None = None
    under: float | None = None
    totals_line: float | None = None

    def complete_match_result(self) -> bool:
        return None not in (self.home, self.draw, self.away)

    def to_backend(self) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        for key in (
            "home",
            "draw",
            "away",
            "home_or_draw",
            "home_or_away",
            "draw_or_away",
            "over",
            "under",
        ):
            value = getattr(self, key)
            if value is not None:
                payload[key] = value
        if self.totals_line is not None:
            payload["totalsLine"] = self.totals_line
        return payload


@dataclass
class SourceMatch:
    external_id: str
    league: str
    league_label: str
    home_team: str
    away_team: str
    starts_at: datetime
    state: str
    detail: str = ""
    minute: int | None = None
    period: str | None = None
    home_goals: int | None = None
    away_goals: int | None = None
    odds: SourceOdds = field(default_factory=SourceOdds)
    regulation_score: tuple[int, int] | None = None
    settlement_uncertain: bool = False

    @property
    def key(self) -> str:
        return self.external_id

    @property
    def score(self) -> tuple[int, int] | None:
        if self.home_goals is None or self.away_goals is None:
            return None
        return self.home_goals, self.away_goals


def american_to_decimal(value: Any) -> float | None:
    """Convertit une cote américaine (+110, -120) en cote décimale."""
    if value is None or value == "":
        return None
    try:
        number = float(str(value).replace("+", "").strip())
    except (TypeError, ValueError):
        return None
    if number == 0:
        return None
    if number > 0:
        decimal = 1 + number / 100
    else:
        decimal = 1 + 100 / abs(number)
    if decimal < 1.01 or decimal > 1000:
        return None
    return round(decimal, 3)


def _moneyline(container: Any) -> float | None:
    if not isinstance(container, dict):
        return None
    for key in ("moneyLine", "moneyline", "price"):
        if key in container:
            return american_to_decimal(container.get(key))
    return None


def _close_odds(container: Any) -> float | None:
    if not isinstance(container, dict):
        return None
    for key in ("close", "current", "open"):
        block = container.get(key)
        if isinstance(block, dict) and "odds" in block:
            return american_to_decimal(block.get("odds"))
    return american_to_decimal(container.get("odds"))


def _apply_margin(value: float | None, margin_percent: float) -> float | None:
    if value is None:
        return None
    adjusted = value * (1 - margin_percent / 100)
    if adjusted < 1.01:
        return None
    return round(adjusted, 3)


def _double_chance(a: float | None, b: float | None) -> float | None:
    if not a or not b or a <= 1 or b <= 1:
        return None
    fair = 1 / (1 / a + 1 / b)
    return round(fair, 3)


def _parse_float(value: Any) -> float | None:
    try:
        parsed = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    return parsed


def _parse_odds(
    raw: Any,
    *,
    margin_percent: float = 6.0,
    max_overround: float = 1.35,
    min_odds: float = 1.1,
    max_odds: float = 30.0,
) -> SourceOdds:
    """Extrait 1X2, double chance et total de buts d'un bloc `odds` ESPN."""
    if not isinstance(raw, dict):
        return SourceOdds()

    home = _moneyline(raw.get("homeTeamOdds"))
    draw = _moneyline(raw.get("drawOdds"))
    away = _moneyline(raw.get("awayTeamOdds"))

    odds = SourceOdds()
    if home and draw and away:
        overround = 1 / home + 1 / draw + 1 / away
        values_ok = all(min_odds <= item <= max_odds for item in (home, draw, away))
        if values_ok and 1.0 <= overround <= max_overround:
            odds.home = round(home, 3)
            odds.draw = round(draw, 3)
            odds.away = round(away, 3)
            odds.home_or_draw = _apply_margin(
                _double_chance(home, draw), margin_percent
            )
            odds.home_or_away = _apply_margin(
                _double_chance(home, away), margin_percent
            )
            odds.draw_or_away = _apply_margin(
                _double_chance(draw, away), margin_percent
            )

    total = raw.get("total")
    line = _parse_float(raw.get("overUnder"))
    if line is None and isinstance(total, dict):
        line = _parse_float(total.get("overUnder"))
    over = under = None
    if isinstance(total, dict):
        over = _close_odds(total.get("over"))
        under = _close_odds(total.get("under"))
    if line is not None and over and under:
        # Le backend n'accepte que des lignes par pas d'un demi-but.
        line = round(line * 2) / 2
        if 0.5 <= line <= 8.0 and min_odds <= over <= max_odds and min_odds <= under <= max_odds:
            odds.over = round(over, 3)
            odds.under = round(under, 3)
            odds.totals_line = line
    return odds


_STATUS_CANCELLED = {"STATUS_CANCELED", "STATUS_CANCELLED"}
_STATUS_POSTPONED = {"STATUS_POSTPONED", "STATUS_SUSPENDED"}
_STATUS_DELAYED = {"STATUS_DELAYED"}


def _status_state(status: dict[str, Any]) -> str:
    type_block = status.get("type") if isinstance(status.get("type"), dict) else {}
    name = str(type_block.get("name") or "").upper()
    state = str(type_block.get("state") or "").lower()
    completed = bool(type_block.get("completed"))
    description = str(type_block.get("description") or "").lower()

    if name in _STATUS_CANCELLED or "cancel" in description:
        return STATE_CANCELLED
    if name in _STATUS_POSTPONED or "postpon" in description or "suspend" in description:
        return STATE_POSTPONED
    if name in _STATUS_DELAYED or "delay" in description:
        return STATE_DELAYED
    if state == "in":
        return STATE_LIVE
    if state == "post":
        return STATE_FINISHED if completed else STATE_POSTPONED
    return STATE_PRE


def _parse_minute(status: dict[str, Any]) -> int | None:
    display = str(status.get("displayClock") or "").strip()
    match = re.match(r"^(\d+)", display)
    if match:
        value = int(match.group(1))
    else:
        clock = status.get("clock")
        try:
            value = int(float(clock) // 60)
        except (TypeError, ValueError):
            return None
    if value < 0 or value > 130:
        return None
    return value


def _competitor_goals(competitor: dict[str, Any]) -> int | None:
    score = competitor.get("score")
    if score is None or score == "":
        return None
    try:
        return int(float(str(score)))
    except (TypeError, ValueError):
        return None


def _linescores(competitor: dict[str, Any]) -> list[int | None]:
    raw = competitor.get("linescores")
    if not isinstance(raw, list):
        return []
    values: list[int | None] = []
    for item in raw:
        if isinstance(item, dict):
            value = item.get("value", item.get("displayValue"))
        else:
            value = item
        try:
            values.append(int(float(str(value))))
        except (TypeError, ValueError):
            values.append(None)
    return values


def _regulation_score(
    home: dict[str, Any],
    away: dict[str, Any],
    period: int | None,
    status: dict[str, Any],
) -> tuple[tuple[int, int] | None, bool]:
    """Score des 90 minutes pour les matchs à prolongations.

    Retourne `(score, incertain)`. Hors prolongations, le score courant suffit.
    En prolongations/tirs au but, seules les deux premières périodes comptent ;
    si les lignes de score manquent, le règlement doit rester manuel.
    """
    home_goals = _competitor_goals(home)
    away_goals = _competitor_goals(away)
    if home_goals is None or away_goals is None:
        return None, True
    type_block = status.get("type") if isinstance(status.get("type"), dict) else {}
    detail = " ".join(
        str(type_block.get(key) or "")
        for key in ("detail", "shortDetail", "description")
    ).lower()
    extra_time = (period or 0) > 2 or any(
        token in detail for token in ("extra time", "penalt", "aet", "pens")
    )
    if not extra_time:
        return (home_goals, away_goals), False
    home_lines = _linescores(home)
    away_lines = _linescores(away)
    if len(home_lines) >= 2 and len(away_lines) >= 2:
        first = home_lines[:2]
        second = away_lines[:2]
        if all(item is not None for item in first + second):
            return (sum(first), sum(second)), False  # type: ignore[arg-type]
    return None, True


def parse_scoreboard(
    payload: dict[str, Any],
    *,
    league: str,
    league_label: str,
    margin_percent: float = 6.0,
    max_overround: float = 1.35,
    min_odds: float = 1.1,
    max_odds: float = 30.0,
) -> list[SourceMatch]:
    """Transforme une réponse scoreboard ESPN en matchs normalisés."""
    events = payload.get("events") if isinstance(payload, dict) else None
    if not isinstance(events, list):
        return []
    matches: list[SourceMatch] = []
    for event in events:
        if not isinstance(event, dict):
            continue
        competition = None
        competitions = event.get("competitions")
        if isinstance(competitions, list) and competitions:
            competition = competitions[0]
        if not isinstance(competition, dict):
            continue
        competitors = competition.get("competitors")
        if not isinstance(competitors, list):
            continue
        home = next(
            (
                item
                for item in competitors
                if isinstance(item, dict) and item.get("homeAway") == "home"
            ),
            None,
        )
        away = next(
            (
                item
                for item in competitors
                if isinstance(item, dict) and item.get("homeAway") == "away"
            ),
            None,
        )
        if not home or not away:
            continue
        home_team = str((home.get("team") or {}).get("displayName") or "").strip()
        away_team = str((away.get("team") or {}).get("displayName") or "").strip()
        external_id = str(event.get("id") or "").strip()
        starts_raw = event.get("date") or competition.get("date")
        if not home_team or not away_team or not external_id or not starts_raw:
            continue
        try:
            starts_at = datetime.fromisoformat(
                str(starts_raw).replace("Z", "+00:00")
            )
        except ValueError:
            continue
        if starts_at.tzinfo is None:
            starts_at = starts_at.replace(tzinfo=timezone.utc)
        starts_at = starts_at.astimezone(timezone.utc)

        status = competition.get("status")
        if not isinstance(status, dict):
            status = event.get("status") if isinstance(event.get("status"), dict) else {}
        state = _status_state(status)
        type_block = status.get("type") if isinstance(status.get("type"), dict) else {}
        detail = str(
            type_block.get("shortDetail")
            or type_block.get("detail")
            or type_block.get("description")
            or ""
        ).strip()[:40]
        period_number = None
        try:
            period_number = int(status.get("period")) if status.get("period") is not None else None
        except (TypeError, ValueError):
            period_number = None

        odds_raw = competition.get("odds")
        odds_block = None
        if isinstance(odds_raw, list) and odds_raw:
            odds_block = odds_raw[0]
        elif isinstance(odds_raw, dict):
            odds_block = odds_raw
        odds = _parse_odds(
            odds_block,
            margin_percent=margin_percent,
            max_overround=max_overround,
            min_odds=min_odds,
            max_odds=max_odds,
        )

        home_goals = _competitor_goals(home)
        away_goals = _competitor_goals(away)
        regulation = None
        uncertain = False
        if state == STATE_FINISHED:
            regulation, uncertain = _regulation_score(
                home, away, period_number, status
            )

        matches.append(
            SourceMatch(
                external_id=external_id,
                league=league,
                league_label=league_label,
                home_team=home_team,
                away_team=away_team,
                starts_at=starts_at,
                state=state,
                detail=detail,
                minute=_parse_minute(status) if state == STATE_LIVE else None,
                period=detail or None,
                home_goals=home_goals,
                away_goals=away_goals,
                odds=odds,
                regulation_score=regulation,
                settlement_uncertain=uncertain,
            )
        )
    return matches


class EspnClient:
    """Client HTTP minimal avec cache mémoire par (ligue, jour)."""

    def __init__(
        self,
        *,
        timeout_seconds: float = 15.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._timeout = timeout_seconds
        self._transport = transport

    async def fetch_league(
        self,
        league: str,
        *,
        day: datetime,
        margin_percent: float = 6.0,
        max_overround: float = 1.35,
        min_odds: float = 1.1,
        max_odds: float = 30.0,
    ) -> list[SourceMatch]:
        date = day.astimezone(timezone.utc).strftime("%Y%m%d")
        url = f"{ESPN_BASE}/{league}/scoreboard"
        headers = {
            "User-Agent": BROWSER_USER_AGENT,
            "Accept": "application/json",
        }
        try:
            async with httpx.AsyncClient(
                timeout=self._timeout,
                transport=self._transport,
                follow_redirects=True,
            ) as client:
                response = await client.get(url, params={"dates": date}, headers=headers)
        except httpx.HTTPError as error:
            raise SourceError(
                f"Source ESPN injoignable pour {league} : {error}"
            ) from error
        if response.status_code != 200:
            raise SourceError(
                f"Source ESPN a répondu HTTP {response.status_code} pour {league}"
            )
        try:
            payload = response.json()
        except ValueError as error:
            raise SourceError(
                f"Réponse ESPN illisible pour {league}"
            ) from error
        if not isinstance(payload, dict):
            raise SourceError(f"Réponse ESPN inattendue pour {league}")
        return parse_scoreboard(
            payload,
            league=league,
            league_label=league,
            margin_percent=margin_percent,
            max_overround=max_overround,
            min_odds=min_odds,
            max_odds=max_odds,
        )
