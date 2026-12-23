from __future__ import annotations

import os
from dataclasses import asdict, dataclass, field, fields
from datetime import datetime, timezone
from typing import Any


# Compétitions suivies par l'application : huit compétitions de football et
# deux ligues nord-américaines (NBA, NFL), toutes servies par l'API publique
# ESPN. Les identifiants sont ceux des tableaux de bord publics ESPN ; les
# libellés sont ceux affichés dans WinnerLife.
ALLOWED_LEAGUES: dict[str, str] = {
    "eng.1": "Premier League",
    "fra.1": "Ligue 1",
    "ger.1": "Bundesliga",
    "esp.1": "LaLiga",
    "ita.1": "Serie A",
    "uefa.champions": "Ligue des champions",
    "uefa.europa": "Ligue Europa",
    "uefa.europa.conf": "Ligue Conférence",
    "nba": "NBA",
    "nfl": "NFL",
}


class ConfigError(ValueError):
    """Réglage refusé : le message est renvoyé tel quel à l'administration."""

    def __init__(self, message: str, code: str = "invalid_config") -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _as_bool(value: Any, label: str) -> bool:
    if isinstance(value, bool):
        return value
    if value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("true", "1", "oui", "yes", "on"):
            return True
        if lowered in ("false", "0", "non", "no", "off"):
            return False
    raise ConfigError(f"{label} doit valoir true ou false")


def _as_int(value: Any, label: str, minimum: int, maximum: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        raise ConfigError(f"{label} doit être un entier") from None
    if parsed < minimum or parsed > maximum:
        raise ConfigError(
            f"{label} doit être compris entre {minimum} et {maximum}"
        )
    return parsed


def _as_float(value: Any, label: str, minimum: float, maximum: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        raise ConfigError(f"{label} doit être un nombre") from None
    if parsed < minimum or parsed > maximum:
        raise ConfigError(
            f"{label} doit être compris entre {minimum} et {maximum}"
        )
    return parsed


@dataclass
class AiConfig:
    """Réglages persistés du service, avec garde-fous par défaut.

    Les plafonds de mise et de cotes restent appliqués par le backend ; ces
    réglages limitent ce que l'IA a le droit de créer ou de modifier.
    """

    enabled: bool = True
    paused: bool = False
    dry_run: bool = False

    auto_create: bool = True
    auto_create_live: bool = True
    auto_close: bool = True
    auto_live: bool = True
    auto_settle: bool = True
    auto_cancel: bool = True
    require_odds: bool = True

    scan_interval_seconds: int = 180
    prematch_window_hours: int = 168
    max_matches_per_cycle: int = 8
    max_managed_matches: int = 60
    close_before_seconds: int = 120
    settle_delay_seconds: int = 180
    live_create_window_minutes: int = 30

    min_odds: float = 1.10
    max_odds: float = 30.0
    odds_margin_percent: float = 6.0
    max_overround: float = 1.35

    source_cache_seconds: int = 300
    future_cache_seconds: int = 900

    leagues: list[str] = field(default_factory=lambda: list(ALLOWED_LEAGUES))
    updated_at: str | None = None
    updated_by: str = "service"

    # Champs non modifiables depuis l'interface : identité du service.
    VERSION = "1.0.0"

    @classmethod
    def from_env(cls) -> "AiConfig":
        config = cls()
        if os.getenv("AI_DRY_RUN", "").strip():
            config.dry_run = os.getenv("AI_DRY_RUN", "0").strip() in (
                "1",
                "true",
                "yes",
            )
        if os.getenv("AI_SCAN_INTERVAL_SECONDS", "").strip():
            config.scan_interval_seconds = _as_int(
                os.getenv("AI_SCAN_INTERVAL_SECONDS"),
                "AI_SCAN_INTERVAL_SECONDS",
                30,
                3600,
            )
        if os.getenv("AI_PREMATCH_WINDOW_HOURS", "").strip():
            config.prematch_window_hours = _as_int(
                os.getenv("AI_PREMATCH_WINDOW_HOURS"),
                "AI_PREMATCH_WINDOW_HOURS",
                6,
                168,
            )
        if os.getenv("AI_LEAGUES", "").strip():
            raw = [
                item.strip()
                for item in os.getenv("AI_LEAGUES", "").split(",")
                if item.strip()
            ]
            config.leagues = raw
            config.validate()
        return config

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "AiConfig":
        if not isinstance(payload, dict):
            raise ConfigError("Configuration IA invalide")
        saved_at = payload.get("updated_at")
        saved_by = payload.get("updated_by")
        config = cls()
        config.apply(dict(payload), actor="stockage")
        # Les métadonnées persistées (dernière modification) sont conservées.
        if isinstance(saved_at, str) and saved_at.strip():
            config.updated_at = saved_at.strip()
        if isinstance(saved_by, str) and saved_by.strip():
            config.updated_by = saved_by.strip()[:80]
        return config

    def apply(self, patch: dict[str, Any], *, actor: str = "admin") -> "AiConfig":
        if not isinstance(patch, dict):
            raise ConfigError("Configuration IA invalide")
        known = {item.name for item in fields(self)} - {
            "updated_at",
            "updated_by",
        }
        patch = {
            key: value
            for key, value in patch.items()
            if key
            not in (
                "version",
                "leagueLabels",
                "availableLeagues",
                "updated_at",
                "updated_by",
            )
        }
        unknown = sorted(set(patch) - known)
        if unknown:
            raise ConfigError(f"Réglage inconnu : {', '.join(unknown)}")

        bool_fields = {
            "enabled": "Activation",
            "paused": "Pause",
            "dry_run": "Mode simulation",
            "auto_create": "Création des matchs à venir",
            "auto_create_live": "Création des matchs en direct",
            "auto_close": "Clôture automatique",
            "auto_live": "Score en direct",
            "auto_settle": "Règlement automatique",
            "auto_cancel": "Annulation des matchs reportés",
            "require_odds": "Exiger des cotes",
        }
        int_ranges = {
            "scan_interval_seconds": ("Intervalle de scan (s)", 30, 3600),
            "prematch_window_hours": ("Fenêtre à venir (h)", 6, 168),
            "max_matches_per_cycle": ("Matchs créés par cycle", 1, 30),
            "max_managed_matches": ("Matchs gérés au total", 5, 200),
            "close_before_seconds": ("Clôture avant le coup d'envoi (s)", 0, 1800),
            "settle_delay_seconds": ("Délai de règlement (s)", 0, 3600),
            "live_create_window_minutes": (
                "Fenêtre de création en direct (min)",
                5,
                120,
            ),
            "source_cache_seconds": ("Cache source live (s)", 30, 1800),
            "future_cache_seconds": ("Cache source à venir (s)", 60, 3600),
        }
        float_ranges = {
            "min_odds": ("Cote minimale", 1.01, 10.0),
            "max_odds": ("Cote maximale", 2.0, 100.0),
            "odds_margin_percent": ("Marge double chance (%)", 0.0, 20.0),
            "max_overround": ("Marge maximale de la source", 1.0, 2.0),
        }

        for key, value in patch.items():
            if key in bool_fields:
                setattr(self, key, _as_bool(value, bool_fields[key]))
            elif key in int_ranges:
                label, minimum, maximum = int_ranges[key]
                setattr(self, key, _as_int(value, label, minimum, maximum))
            elif key in float_ranges:
                label, minimum, maximum = float_ranges[key]
                setattr(self, key, _as_float(value, label, minimum, maximum))
            elif key == "leagues":
                if not isinstance(value, list) or not value:
                    raise ConfigError("Sélectionnez au moins une compétition")
                leagues = []
                for item in value:
                    slug = str(item).strip()
                    if slug not in ALLOWED_LEAGUES:
                        raise ConfigError(f"Compétition inconnue : {slug}")
                    if slug not in leagues:
                        leagues.append(slug)
                self.leagues = leagues

        self.validate()
        self.updated_at = _now_iso()
        self.updated_by = str(actor or "admin")[:80]
        return self

    def validate(self) -> None:
        if not self.leagues:
            raise ConfigError("Sélectionnez au moins une compétition")
        if self.min_odds >= self.max_odds:
            raise ConfigError(
                "La cote minimale doit être inférieure à la cote maximale"
            )
        if self.max_managed_matches < self.max_matches_per_cycle:
            raise ConfigError(
                "Le plafond de matchs gérés doit être supérieur ou égal aux "
                "créations par cycle"
            )
        for slug in self.leagues:
            if slug not in ALLOWED_LEAGUES:
                raise ConfigError(f"Compétition inconnue : {slug}")

    def to_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["version"] = self.VERSION
        return payload

    def to_public(self) -> dict[str, Any]:
        payload = self.to_dict()
        payload["leagueLabels"] = {
            slug: ALLOWED_LEAGUES[slug] for slug in self.leagues
        }
        payload["availableLeagues"] = [
            {"id": slug, "label": label}
            for slug, label in ALLOWED_LEAGUES.items()
        ]
        return payload
