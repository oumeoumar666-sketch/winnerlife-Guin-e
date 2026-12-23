"""Types et outils communs aux passerelles de paiement."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Mapping


class ProviderError(Exception):
    """Erreur normalisée remontée par une passerelle.

    `uncertain=True` signale qu'on ne sait pas si l'opérateur a exécuté
    l'opération (timeout, 5xx) : pour un retrait, les fonds ne doivent jamais
    être remboursés automatiquement dans ce cas.
    """

    def __init__(
        self,
        message: str,
        *,
        code: str = "provider_error",
        retryable: bool = True,
        uncertain: bool = False,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.retryable = retryable
        self.uncertain = uncertain


class ProviderNotConfigured(ProviderError):
    def __init__(self, message: str, *, code: str = "provider_not_configured") -> None:
        super().__init__(message, code=code, retryable=False, uncertain=False)


@dataclass
class CollectionRequest:
    reference: str
    amount_gnf: int
    currency: str
    phone_number: str
    user_id: str
    transaction_id: str
    return_url: str = ""
    cancel_url: str = ""
    notif_url: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class PayoutRequest:
    reference: str
    amount_gnf: int
    currency: str
    phone_number: str
    user_id: str
    transaction_id: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class ProviderResult:
    status: str  # pending | processing | succeeded | failed | manual_review
    provider_ref: str | None = None
    provider_token: str | None = None
    payment_url: str | None = None
    instructions: list[str] = field(default_factory=list)
    failure_code: str | None = None
    failure_message: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class ProviderStatus:
    status: str  # pending | processing | succeeded | failed | expired | unknown
    provider_ref: str | None = None
    amount_gnf: int | None = None
    currency: str | None = None
    raw_status: str | None = None
    message: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class WebhookEvent:
    reference: str | None
    status: str
    provider_ref: str | None = None
    amount_gnf: int | None = None
    currency: str | None = None
    raw_status: str | None = None
    event_key: str = ""
    message: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class FloatSnapshot:
    available_gnf: int | None
    currency: str = "GNF"
    source: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


def normalize_phone_number(raw: Any) -> str:
    """Normalise un numéro guinéen (+224 6XX XX XX XX) pour l'opérateur."""
    digits = re.sub(r"\D", "", str(raw or ""))
    if digits.startswith("00224"):
        digits = digits[5:]
    elif digits.startswith("224") and len(digits) >= 11:
        digits = digits[3:]
    if not 8 <= len(digits) <= 15:
        raise ValueError("Numéro Mobile Money invalide")
    if len(digits) == 9:
        return f"+224{digits}"
    return f"+{digits}"


def parse_amount(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, float):
        return int(value) if value.is_integer() and value > 0 else None
    if isinstance(value, str):
        cleaned = value.strip().replace(" ", "").replace("\u00a0", "")
        if cleaned.isdigit():
            amount = int(cleaned)
            return amount if amount > 0 else None
    return None


def _clean_key(raw: Any) -> str:
    return str(raw or "").strip().upper().replace("-", "_").replace(" ", "_")


def normalize_status(raw: Any) -> str:
    """Convertit un statut opérateur en statut interne normalisé."""
    key = _clean_key(raw)
    if not key:
        return "unknown"
    failed_tokens = (
        "UNSUCCESS",
        "FAIL",
        "REJECT",
        "DECLINE",
        "CANCEL",
        "ERROR",
        "REFUS",
        "ECHEC",
        "ÉCHEC",
        "KO",
    )
    expired_tokens = ("EXPIRE", "TIMEOUT", "TIMED_OUT")
    success_tokens = (
        "SUCCESS",
        "COMPLETED",
        "COMPLETE",
        "PAID",
        "ACCEPTED",
        "CONFIRMED",
        "DISBURSED",
        "PAYMENT_DONE",
        "OK",
    )
    processing_tokens = (
        "PROCESSING",
        "IN_PROGRESS",
        "INPROGRESS",
        "SENT",
        "EXECUTING",
        "SUBMITTED",
    )
    pending_tokens = (
        "PENDING",
        "INITIATED",
        "CREATED",
        "WAITING",
        "NEW",
        "AUTHORIZED",
        "OPEN",
        "STARTED",
    )
    if any(token in key for token in failed_tokens):
        return "failed"
    if any(token in key for token in expired_tokens):
        return "expired"
    if any(token in key for token in success_tokens):
        return "succeeded"
    if any(token in key for token in processing_tokens):
        return "processing"
    if any(token in key for token in pending_tokens):
        return "pending"
    return "unknown"


def _first(mapping: Mapping[str, Any], keys: tuple[str, ...]) -> Any:
    for key in keys:
        value = mapping.get(key)
        if value not in (None, ""):
            return value
    return None


def _flat_payload(payload: Mapping[str, Any]) -> dict[str, Any]:
    flat: dict[str, Any] = dict(payload)
    for nested_key in ("data", "transaction", "payment", "body", "result"):
        nested = payload.get(nested_key)
        if isinstance(nested, Mapping):
            for key, value in nested.items():
                flat.setdefault(key, value)
    return flat


def extract_webhook_fields(
    payload: Mapping[str, Any], raw_body: bytes = b""
) -> dict[str, Any]:
    flat = _flat_payload(payload)
    reference = _first(
        flat,
        (
            "order_id",
            "orderId",
            "ordernumber",
            "order_number",
            "merchant_order_id",
            "merchantOrderId",
            "reference",
            "merchant_reference",
            "external_id",
            "externalId",
            "customer_reference",
        ),
    )
    if reference is not None:
        reference = str(reference).strip()
    raw_status = _first(
        flat,
        (
            "status",
            "transaction_status",
            "transactionStatus",
            "payment_status",
            "paymentStatus",
            "state",
        ),
    )
    provider_ref = _first(
        flat,
        (
            "txnid",
            "txn_id",
            "transaction_id",
            "transactionId",
            "provider_ref",
            "providerRef",
            "payment_id",
            "paymentId",
        ),
    )
    if provider_ref is not None:
        provider_ref = str(provider_ref).strip()
    amount = parse_amount(
        _first(
            flat,
            (
                "amount",
                "montant",
                "transaction_amount",
                "transactionAmount",
                "total_amount",
                "totalAmount",
            ),
        )
    )
    currency_raw = _first(flat, ("currency", "devise", "currency_code"))
    currency = str(currency_raw).strip().upper() if currency_raw else None
    message = _first(flat, ("message", "reason", "failure_reason", "error_message"))
    if any(key in flat for key in ("error", "errors")):
        message = message or json.dumps(flat.get("error") or flat.get("errors"), ensure_ascii=False)

    event_id = _first(
        flat,
        (
            "event_id",
            "eventId",
            "notification_id",
            "notificationId",
            "webhook_id",
            "webhookId",
            "id",
        ),
    )
    if event_id:
        event_key = f"event:{str(event_id).strip()}"
    elif reference or provider_ref:
        event_key = (
            f"{reference or ''}:{raw_status or ''}:{provider_ref or ''}:"
            f"{amount if amount is not None else ''}"
        )
    else:
        digest = hashlib.sha256(raw_body or json.dumps(payload).encode("utf-8")).hexdigest()
        event_key = f"sha256:{digest[:32]}"
    if len(event_key) > 200:
        event_key = "sha256:" + hashlib.sha256(event_key.encode("utf-8")).hexdigest()
    return {
        "reference": reference,
        "raw_status": str(raw_status).strip() if raw_status is not None else None,
        "status": normalize_status(raw_status),
        "provider_ref": provider_ref,
        "amount_gnf": amount,
        "currency": currency,
        "message": str(message)[:300] if message else None,
        "event_key": event_key,
        "metadata": flat,
    }
