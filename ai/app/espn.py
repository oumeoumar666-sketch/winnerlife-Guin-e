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

from .config import ALLOWED_LEAGUES

ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer"
ESPN_SPORTS_BASE = "https://site.api.espn.com/apis/site/v2/sports"
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

SPORT_FOOTBALL = "football"
SPORT_BASKETBALL = "basketball"
SPORT_AMERICAN_FOOTBALL = "american_football"

# Ligues multi-sports : (sport WinnerLife, segment ESPN, identifiant ESPN).
# Les ligues de football (eng.1, uefa.champions…) utilisent le segment
# « soccer » et gardent leur identifiant comme slug.
LEAGUE_SPORTS: dict[str, tuple[str, str, str]] = {
    "nba": (SPORT_BASKETBALL, "basketball", "nba"),
    "nfl": (SPORT_AMERICAN_FOOTBALL, "football", "nfl"),
}


def sport_for_league(league: str) -> str:
    entry = LEAGUE_SPORTS.get(league)
    return entry[0] if entry else SPORT_FOOTBALL


def _espn_route(league: str) -> tuple[str, str]:
    entry = LEAGUE_SPORTS.get(league)
    if entry:
        return entry[1], entry[2]
    return "soccer", league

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
    handicap_line: float | None = None
    handicap_home: float | None = None
    handicap_away: float | None = None
    draw_no_bet_home: float | None = None
    draw_no_bet_away: float | None = None

    def complete_match_result(self, *, two_way: bool = False) -> bool:
        if two_way:
            return self.home is not None and self.away is not None
        return None not in (self.home, self.draw, self.away)

    def complete_handicap(self) -> bool:
        return None not in (
            self.handicap_line,
            self.handicap_home,
            self.handicap_away,
        )

    def complete_draw_no_bet(self) -> bool:
        return self.draw_no_bet_home is not None and self.draw_no_bet_away is not None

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
        for key, field_name in (
            ("handicapHome", "handicap_home"),
            ("handicapAway", "handicap_away"),
            ("drawNoBetHome", "draw_no_bet_home"),
            ("drawNoBetAway", "draw_no_bet_away"),
        ):
            value = getattr(self, field_name)
            if value is not None:
                payload[key] = value
        if self.handicap_line is not None:
            payload["handicapLine"] = self.handicap_line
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
    sport: str = SPORT_FOOTBALL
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


def _decimal_odds(value: Any) -> float | None:
    """Convertit une cote américaine (+115, -120) ou décimale (1.75)."""
    if value is None or value == "" or isinstance(value, bool):
        return None
    try:
        number = float(str(value).replace("+", "").strip())
    except (TypeError, ValueError):
        return None
    if number == 0:
        return None
    # Une cote américaine vaut au moins 100 en valeur absolue ; une valeur
    # plus petite est donc une cote décimale (1,01 à 99,99) ou une donnée
    # invalide, jamais une cote américaine.
    if abs(number) < 100.0:
        if number <= 1.0:
            return None
        decimal = round(number, 3)
        if decimal < 1.01 or decimal > 1000:
            return None
        return decimal
    return american_to_decimal(value)


def _price_value(container: Any) -> float | None:
    """Lit une cote ESPN, quel que soit le format du fournisseur.

    Gère l'ancien format (`homeTeamOdds.moneyLine`) comme le format actuel
    DraftKings (`moneyline.home.close.odds`, `drawOdds.moneyLine`, blocs
    `total.over.close.odds`) et les cotes déjà décimales.
    """
    if isinstance(container, dict):
        for key in ("close", "current", "open"):
            block = container.get(key)
            if isinstance(block, dict):
                price = _price_value(block)
                if price is not None:
                    return price
        for key in ("odds", "price", "moneyLine", "moneyline"):
            if key in container:
                price = _price_value(container.get(key))
                if price is not None:
                    return price
        return None
    return _decimal_odds(container)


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
    if isinstance(value, bool):
        return None
    try:
        parsed = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    return parsed


def _parse_line(value: Any) -> float | None:
    """Lit une ligne signée (« -2.5 », « +7 », 3.5) ; « PK »/« EV » → None."""
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip()
    if not text or text.upper() in ("PK", "EV", "EVEN", "N/A", "-"):
        return None
    try:
        return float(text.replace("+", ""))
    except ValueError:
        return None


def _line_value(container: Any) -> float | None:
    """Lit `line` dans un bloc ESPN (`close.line`, `current.line`, `line`)."""
    if not isinstance(container, dict):
        return None
    for key in ("close", "current", "open"):
        block = container.get(key)
        if isinstance(block, dict) and "line" in block:
            line = _parse_line(block.get("line"))
            if line is not None:
                return line
    if "line" in container:
        return _parse_line(container.get("line"))
    return None


def _parse_handicap(
    raw: dict[str, Any],
    *,
    sport: str,
    min_odds: float,
    max_odds: float,
) -> tuple[float | None, float | None, float | None]:
    """Extrait le handicap (spread) du point de vue de l'équipe à domicile.

    Format DraftKings : `pointSpread.home.close = {line:"-2.5", odds:"-110"}`
    et `pointSpread.away.close = {line:"+2.5", odds:"-110"}`. À défaut, la
    ligne `spread` (signée côté domicile) sert de repli.
    """
    home_line = away_line = None
    home_odds = away_odds = None
    point_spread = raw.get("pointSpread")
    if isinstance(point_spread, dict):
        home_block = point_spread.get("home")
        away_block = point_spread.get("away")
        home_line = _line_value(home_block)
        away_line = _line_value(away_block)
        home_odds = _price_value(home_block)
        away_odds = _price_value(away_block)
    if home_line is None and away_line is None:
        spread = _parse_line(raw.get("spread"))
        if spread is not None:
            home_line = spread
            away_line = -spread
    if home_line is None and away_line is not None:
        home_line = -away_line
    if home_line is None or home_odds is None or away_odds is None:
        return None, None, None
    if not (min_odds <= home_odds <= max_odds and min_odds <= away_odds <= max_odds):
        return None, None, None
    home_line = round(home_line * 2) / 2
    limit = 9.5 if sport == SPORT_FOOTBALL else 30.0
    if home_line == 0 or abs(home_line) < 0.5 or abs(home_line) > limit:
        return None, None, None
    return home_line, round(home_odds, 3), round(away_odds, 3)


def _parse_odds(
    raw: Any,
    *,
    sport: str = SPORT_FOOTBALL,
    margin_percent: float = 6.0,
    max_overround: float = 1.35,
    min_odds: float = 1.1,
    max_odds: float = 30.0,
) -> SourceOdds:
    """Extrait résultat (1X2 ou deux issues), double chance (football),
    handicap, remis à zéro (football) et total (buts ou points) d'un bloc
    `odds` ESPN.
    """
    if not isinstance(raw, dict):
        return SourceOdds()
    two_way = sport != SPORT_FOOTBALL

    moneyline = raw.get("moneyline")
    if not isinstance(moneyline, dict):
        moneyline = {}
    home = _price_value(raw.get("homeTeamOdds"))
    if home is None:
        home = _price_value(moneyline.get("home"))
    draw = _price_value(raw.get("drawOdds"))
    if draw is None:
        draw = _price_value(moneyline.get("draw"))
    away = _price_value(raw.get("awayTeamOdds"))
    if away is None:
        away = _price_value(moneyline.get("away"))

    odds = SourceOdds()
    if two_way:
        if home and away:
            overround = 1 / home + 1 / away
            values_ok = all(min_odds <= item <= max_odds for item in (home, away))
            if values_ok and 1.0 <= overround <= max_overround:
                odds.home = round(home, 3)
                odds.away = round(away, 3)
    elif home and draw and away:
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
            # Remis à zéro dérivé du 1X2 : cote juste = 1 + cote adverse /
            # cote équipe (probabilités implicites), puis marge de sécurité.
            odds.draw_no_bet_home = _apply_margin(
                round(1 + home / away, 3), margin_percent
            )
            odds.draw_no_bet_away = _apply_margin(
                round(1 + away / home, 3), margin_percent
            )

    handicap_line, handicap_home, handicap_away = _parse_handicap(
        raw, sport=sport, min_odds=min_odds, max_odds=max_odds
    )
    if handicap_line is not None:
        odds.handicap_line = handicap_line
        odds.handicap_home = handicap_home
        odds.handicap_away = handicap_away

    total = raw.get("total")
    line = _parse_float(raw.get("overUnder"))
    if line is None and isinstance(total, dict):
        line = _parse_float(total.get("overUnder"))
    over = under = None
    if isinstance(total, dict):
        over = _price_value(total.get("over"))
        under = _price_value(total.get("under"))
    if line is not None and over and under:
        # Le backend attend des lignes par pas d'un demi-but / demi-point.
        line = round(line * 2) / 2
        if two_way:
            line_ok = 20.0 <= line <= 300.0
        else:
            line_ok = 0.5 <= line <= 8.0
        if line_ok and min_odds <= over <= max_odds and min_odds <= under <= max_odds:
            odds.over = round(over, 3)
            odds.under = round(under, 3)
            odds.totals_line = line
    return odds


def _best_odds(
    raw: Any,
    *,
    sport: str = SPORT_FOOTBALL,
    margin_percent: float = 6.0,
    max_overround: float = 1.35,
    min_odds: float = 1.1,
    max_odds: float = 30.0,
) -> SourceOdds:
    """Choisit le bloc de cotes ESPN le plus complet.

    ESPN peut renvoyer plusieurs fournisseurs ; on préfère un bloc avec un
    résultat complet, un handicap et un total, sans jamais mélanger les cotes
    de deux fournisseurs.
    """
    if isinstance(raw, list):
        blocks = [block for block in raw if isinstance(block, dict)]
    elif isinstance(raw, dict):
        blocks = [raw]
    else:
        blocks = []
    two_way = sport != SPORT_FOOTBALL
    best = SourceOdds()
    best_score = -1
    for block in blocks:
        candidate = _parse_odds(
            block,
            sport=sport,
            margin_percent=margin_percent,
            max_overround=max_overround,
            min_odds=min_odds,
            max_odds=max_odds,
        )
        score = 0
        if candidate.complete_match_result(two_way=two_way):
            score += 10
        if candidate.totals_line is not None:
            score += 3
        if candidate.over is not None and candidate.under is not None:
            score += 1
        if candidate.complete_handicap():
            score += 2
        if candidate.home is not None:
            score += 1
        if score > best_score:
            best_score = score
            best = candidate
    return best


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
    *,
    sport: str = SPORT_FOOTBALL,
) -> tuple[tuple[int, int] | None, bool]:
    """Score de règlement : 90 minutes en football, score final ailleurs.

    Retourne `(score, incertain)`. Hors prolongations, le score courant suffit.
    En football, en prolongations/tirs au but, seules les deux premières
    périodes comptent ; si les lignes de score manquent, le règlement doit
    rester manuel. En basket et football américain, la prolongation fait
    partie du score final.
    """
    home_goals = _competitor_goals(home)
    away_goals = _competitor_goals(away)
    if home_goals is None or away_goals is None:
        return None, True
    if sport != SPORT_FOOTBALL:
        return (home_goals, away_goals), False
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
    sport: str = SPORT_FOOTBALL,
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

        odds = _best_odds(
            competition.get("odds"),
            sport=sport,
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
                home, away, period_number, status, sport=sport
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
                sport=sport,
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
        sport = sport_for_league(league)
        espn_sport, espn_league = _espn_route(league)
        url = f"{ESPN_SPORTS_BASE}/{espn_sport}/{espn_league}/scoreboard"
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
            league_label=ALLOWED_LEAGUES.get(league, league),
            sport=sport,
            margin_percent=margin_percent,
            max_overround=max_overround,
            min_odds=min_odds,
            max_odds=max_odds,
        )
