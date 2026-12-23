"""Faux backend Node et outils de test pour le service de paiements."""

from __future__ import annotations

import hashlib
import hmac
import json
from datetime import datetime, timezone

from app.backend import BackendError
from app.config import PaymentConfig

START = datetime(2026, 12, 22, 10, 0, 0, tzinfo=timezone.utc)


class Clock:
    def __init__(self, start: datetime = START) -> None:
        self.current = start

    def __call__(self) -> datetime:
        return self.current

    def advance(self, **kwargs) -> datetime:
        from datetime import timedelta

        self.current = self.current + timedelta(**kwargs)
        return self.current


class FakeBackend:
    """Reproduit les routes internes /internal/payments/transactions/..."""

    def __init__(self) -> None:
        self.transactions: dict[str, dict] = {}
        self.confirm_calls: list[dict] = []
        self.cancel_calls: list[dict] = []
        self.failures: list[Exception] = []
        self.down = False
        self.ping_failure = False

    def add_transaction(
        self,
        tx_id: str,
        *,
        kind: str = "deposit",
        amount_gnf: int = 50_000,
        user_id: str = "user_1",
        status: str = "pending",
    ) -> dict:
        signed = int(amount_gnf) if kind == "deposit" else -int(amount_gnf)
        tx = {
            "id": tx_id,
            "userId": user_id,
            "kind": kind,
            "amountGNF": signed,
            "status": status,
            "reference": None,
        }
        self.transactions[tx_id] = tx
        return tx

    async def ping(self) -> dict:
        if self.ping_failure or self.down:
            raise BackendError("Backend injoignable")
        return {"success": True, "status": "ok"}

    async def get_transaction(self, transaction_id: str) -> dict:
        if self.down:
            raise BackendError("Backend injoignable")
        tx = self.transactions.get(transaction_id)
        if tx is None:
            raise BackendError("Opération inconnue", code="transaction_not_found", status=404)
        return dict(tx)

    def _check(self, transaction_id: str, *, kind: str, amount_gnf: int) -> dict:
        if self.down:
            raise BackendError("Backend injoignable")
        if self.failures:
            raise self.failures.pop(0)
        tx = self.transactions.get(transaction_id)
        if tx is None:
            raise BackendError("Opération inconnue", code="transaction_not_found", status=404)
        if tx["kind"] != kind:
            raise BackendError("Type incompatible", code="kind_mismatch", status=409)
        if abs(int(tx["amountGNF"])) != int(amount_gnf):
            raise BackendError("Montant incohérent", code="amount_mismatch", status=409)
        return tx

    async def confirm_transaction(
        self,
        transaction_id: str,
        *,
        kind: str,
        amount_gnf: int,
        intent_id: str,
        reference: str,
        provider_ref: str | None = None,
    ) -> dict:
        self.confirm_calls.append(
            {
                "transactionId": transaction_id,
                "kind": kind,
                "amountGNF": amount_gnf,
                "intentId": intent_id,
                "reference": reference,
                "providerRef": provider_ref,
            }
        )
        tx = self._check(transaction_id, kind=kind, amount_gnf=amount_gnf)
        if tx["status"] != "pending":
            raise BackendError("Opération déjà traitée", code="invalid_state", status=409)
        tx["status"] = "completed"
        return {"success": True, "transaction": dict(tx), "newBalanceGNF": 100_000}

    async def cancel_transaction(
        self,
        transaction_id: str,
        *,
        kind: str,
        amount_gnf: int,
        intent_id: str,
        reference: str,
        reason: str | None = None,
        provider_ref: str | None = None,
    ) -> dict:
        self.cancel_calls.append(
            {
                "transactionId": transaction_id,
                "kind": kind,
                "amountGNF": amount_gnf,
                "intentId": intent_id,
                "reference": reference,
                "reason": reason,
            }
        )
        tx = self._check(transaction_id, kind=kind, amount_gnf=amount_gnf)
        if tx["status"] != "pending":
            raise BackendError("Opération déjà traitée", code="invalid_state", status=409)
        tx["status"] = "cancelled"
        return {"success": True, "transaction": dict(tx), "newBalanceGNF": 50_000}


def make_config(**overrides) -> PaymentConfig:
    values = {
        "provider": "sandbox",
        "service_token": "secret-test",
        "backend_url": "http://backend.test",
        "public_url": "https://payments.test",
        "db_path": ":memory:",
        "disable_scheduler": True,
        "sandbox_webhook_secret": "sandbox-secret",
        "sandbox_payout_outcome": "pending",
        "callback_retry_base_seconds": 5,
        "callback_max_attempts": 3,
        "reconcile_min_age_seconds": 0,
        "payout_review_after_seconds": 600,
        "collection_ttl_seconds": 1800,
    }
    values.update(overrides)
    return PaymentConfig(**values)


def sign_sandbox(raw_body: bytes, secret: str = "sandbox-secret") -> str:
    digest = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def webhook_body(reference: str, status: str, **extra) -> bytes:
    payload = {
        "event_id": extra.pop("event_id", f"evt-{reference}-{status}"),
        "order_id": reference,
        "status": status,
        "amount": extra.pop("amount", 50_000),
        "currency": extra.pop("currency", "GNF"),
    }
    payload.update(extra)
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")
