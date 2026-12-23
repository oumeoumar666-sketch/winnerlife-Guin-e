"""Configuration du service d'agrégation de paiements.

Toutes les valeurs viennent de l'environnement (Render) ou d'un fichier `.env`
en développement. Aucun secret n'est jamais renvoyé au navigateur ni au
backend Node : seuls le status, le mode et les noms de variables manquantes
sont exposés à l'administration.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

PROVIDERS = ("sandbox", "orange_money")
PAYOUT_OUTCOMES = ("pending", "success", "failed")
DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "payments.sqlite3"


class ConfigError(ValueError):
    def __init__(self, message: str, *, code: str = "invalid_config") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def _env(name: str, default: str = "") -> str:
    value = os.getenv(name)
    if value is None:
        return default
    return str(value).strip()


def _int_env(name: str, default: int, *, minimum: int = 1) -> int:
    raw = _env(name)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


def _float_env(name: str, default: float, *, minimum: float = 0.1) -> float:
    raw = _env(name)
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


def _bool_env(name: str, default: bool = False) -> bool:
    raw = _env(name).lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "oui", "on")


@dataclass
class PaymentConfig:
    # --- Général -----------------------------------------------------------
    provider: str = "sandbox"
    service_token: str = ""
    backend_token: str = ""
    backend_url: str = "http://127.0.0.1:3000"
    public_url: str = ""
    db_path: str = str(DEFAULT_DB_PATH)
    disable_scheduler: bool = False
    reconcile_interval_seconds: int = 30
    reconcile_min_age_seconds: int = 20
    callback_retry_base_seconds: int = 5
    callback_max_attempts: int = 12
    collection_ttl_seconds: int = 1800
    payout_review_after_seconds: int = 900
    min_amount_gnf: int = 1
    max_amount_gnf: int = 100_000_000
    allowed_currencies: tuple[str, ...] = ("GNF",)

    # --- Sandbox -----------------------------------------------------------
    sandbox_webhook_secret: str = "sandbox-webhook-secret"
    sandbox_payout_outcome: str = "pending"
    sandbox_float_gnf: int = 10_000_000

    # --- Orange Money (API officielle) ------------------------------------
    orange_client_id: str = ""
    orange_client_secret: str = ""
    orange_merchant_key: str = ""
    orange_webhook_secret: str = ""
    orange_signature_header: str = "X-Orange-Signature"
    orange_country: str = "gn"
    orange_currency: str = "GNF"
    orange_timeout_seconds: float = 15.0
    orange_token_url: str = "https://api.orange.com/oauth/v3/token"
    orange_collection_url: str = ""
    orange_status_url: str = ""
    orange_status_method: str = "POST"
    orange_payout_url: str = ""
    orange_balance_url: str = ""
    orange_return_url: str = ""
    orange_cancel_url: str = ""
    orange_notif_url: str = ""

    # --- Divers ------------------------------------------------------------
    extra: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.provider = (self.provider or "sandbox").strip().lower()
        self.service_token = (self.service_token or "").strip()
        self.backend_token = (self.backend_token or self.service_token or "").strip()
        self.backend_url = (self.backend_url or "http://127.0.0.1:3000").strip().rstrip("/")
        if self.backend_url.lower().endswith("/api"):
            self.backend_url = self.backend_url[:-4].rstrip("/")
        self.public_url = (self.public_url or "").strip().rstrip("/")
        if not self.public_url:
            self.public_url = "http://127.0.0.1:8000"
        self.orange_country = (self.orange_country or "gn").strip().lower()
        self.orange_currency = (self.orange_currency or "GNF").strip().upper()
        self.sandbox_payout_outcome = (
            self.sandbox_payout_outcome or "pending"
        ).strip().lower()
        base = "https://api.orange.com/orange-money-webpay/" + self.orange_country + "/v1"
        if not self.orange_collection_url:
            self.orange_collection_url = base + "/webpayment"
        if not self.orange_status_url:
            self.orange_status_url = base + "/transactionstatus"
        if not self.orange_notif_url:
            self.orange_notif_url = f"{self.public_url}/webhooks/orange"
        if not self.orange_return_url:
            self.orange_return_url = f"{self.public_url}/payment/return"
        if not self.orange_cancel_url:
            self.orange_cancel_url = f"{self.public_url}/payment/cancel"

    @classmethod
    def from_env(cls) -> "PaymentConfig":
        return cls(
            provider=_env("PAYMENTS_PROVIDER", "sandbox"),
            service_token=_env("PAYMENTS_SERVICE_TOKEN"),
            backend_token=_env("PAYMENTS_BACKEND_TOKEN"),
            backend_url=_env("BACKEND_URL", "http://127.0.0.1:3000"),
            public_url=_env("PAYMENTS_PUBLIC_URL"),
            db_path=_env("PAYMENTS_DB_PATH", str(DEFAULT_DB_PATH)),
            disable_scheduler=_bool_env("PAYMENTS_DISABLE_SCHEDULER", False),
            reconcile_interval_seconds=_int_env(
                "PAYMENTS_RECONCILE_INTERVAL_SECONDS", 30, minimum=5
            ),
            reconcile_min_age_seconds=_int_env(
                "PAYMENTS_RECONCILE_MIN_AGE_SECONDS", 20, minimum=0
            ),
            callback_retry_base_seconds=_int_env(
                "PAYMENTS_CALLBACK_RETRY_BASE_SECONDS", 5, minimum=1
            ),
            callback_max_attempts=_int_env(
                "PAYMENTS_CALLBACK_MAX_ATTEMPTS", 12, minimum=1
            ),
            collection_ttl_seconds=_int_env(
                "PAYMENTS_COLLECTION_TTL_SECONDS", 1800, minimum=60
            ),
            payout_review_after_seconds=_int_env(
                "PAYMENTS_PAYOUT_REVIEW_AFTER_SECONDS", 900, minimum=60
            ),
            min_amount_gnf=_int_env("PAYMENTS_MIN_AMOUNT_GNF", 1, minimum=1),
            max_amount_gnf=_int_env(
                "PAYMENTS_MAX_AMOUNT_GNF", 100_000_000, minimum=1
            ),
            sandbox_webhook_secret=_env(
                "SANDBOX_WEBHOOK_SECRET", "sandbox-webhook-secret"
            ),
            sandbox_payout_outcome=_env("SANDBOX_PAYOUT_OUTCOME", "pending"),
            sandbox_float_gnf=_int_env(
                "SANDBOX_FLOAT_GNF", 10_000_000, minimum=0
            ),
            orange_client_id=_env("ORANGE_CLIENT_ID"),
            orange_client_secret=_env("ORANGE_CLIENT_SECRET"),
            orange_merchant_key=_env("ORANGE_MERCHANT_KEY"),
            orange_webhook_secret=_env("ORANGE_WEBHOOK_SECRET"),
            orange_signature_header=_env(
                "ORANGE_SIGNATURE_HEADER", "X-Orange-Signature"
            ),
            orange_country=_env("ORANGE_COUNTRY", "gn"),
            orange_currency=_env("ORANGE_CURRENCY", "GNF"),
            orange_timeout_seconds=_float_env(
                "ORANGE_TIMEOUT_SECONDS", 15.0, minimum=1.0
            ),
            orange_token_url=_env(
                "ORANGE_TOKEN_URL", "https://api.orange.com/oauth/v3/token"
            ),
            orange_collection_url=_env("ORANGE_COLLECTION_URL"),
            orange_status_url=_env("ORANGE_STATUS_URL"),
            orange_status_method=_env("ORANGE_STATUS_METHOD", "POST").upper(),
            orange_payout_url=_env("ORANGE_PAYOUT_URL"),
            orange_balance_url=_env("ORANGE_BALANCE_URL"),
            orange_return_url=_env("ORANGE_RETURN_URL"),
            orange_cancel_url=_env("ORANGE_CANCEL_URL"),
            orange_notif_url=_env("ORANGE_NOTIF_URL"),
        )

    # --- Validation --------------------------------------------------------

    def validation_errors(self) -> list[str]:
        """Liste les problèmes bloquants (sans jamais exposer de secret)."""
        errors: list[str] = []
        if self.provider not in PROVIDERS:
            errors.append(
                f"PAYMENTS_PROVIDER invalide ({self.provider}) : utiliser "
                + " ou ".join(PROVIDERS)
            )
        if not self.service_token:
            errors.append("PAYMENTS_SERVICE_TOKEN manquant")
        if self.sandbox_payout_outcome not in PAYOUT_OUTCOMES:
            errors.append(
                "SANDBOX_PAYOUT_OUTCOME invalide : pending, success ou failed"
            )
        if self.provider == "orange_money":
            errors.extend(self.orange_missing_config())
        return errors

    def orange_missing_config(self) -> list[str]:
        missing: list[str] = []
        if not self.orange_client_id:
            missing.append("ORANGE_CLIENT_ID")
        if not self.orange_client_secret:
            missing.append("ORANGE_CLIENT_SECRET")
        if not self.orange_merchant_key:
            missing.append("ORANGE_MERCHANT_KEY")
        if not self.orange_webhook_secret:
            missing.append("ORANGE_WEBHOOK_SECRET")
        if not self.orange_collection_url:
            missing.append("ORANGE_COLLECTION_URL")
        if not self.orange_notif_url:
            missing.append("ORANGE_NOTIF_URL")
        return missing

    def provider_missing(self) -> list[str]:
        if self.provider == "orange_money":
            return self.orange_missing_config()
        return []

    @property
    def provider_ready(self) -> bool:
        return self.provider in PROVIDERS and not self.provider_missing()

    @property
    def ready(self) -> bool:
        return not self.validation_errors()

    def require_ready(self) -> None:
        errors = self.validation_errors()
        if errors:
            raise ConfigError("Configuration invalide : " + "; ".join(errors))

    def public_summary(self) -> dict[str, Any]:
        """Résumé sûr pour /status et l'écran Gestion (aucun secret)."""
        return {
            "provider": self.provider,
            "mode": "sandbox" if self.provider == "sandbox" else "live",
            "providerConfigured": self.provider_ready,
            "providerMissing": self.provider_missing(),
            "payoutConfigured": (
                self.provider == "sandbox" or bool(self.orange_payout_url)
            ),
            "currency": (
                "GNF" if self.provider == "sandbox" else self.orange_currency
            ),
            "collectionTtlSeconds": self.collection_ttl_seconds,
        }
