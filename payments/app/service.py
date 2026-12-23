"""Moteur du service d'agrégation de paiements WinnerLife.

Responsabilités :
- créer une intention de dépôt (encaissement) ou de retrait (décaissement) ;
- appeler la passerelle configurée (sandbox ou Orange Money) ;
- valider les webhooks signés et interroger le statut de l'opérateur ;
- tenir une machine à états idempotente ;
- demander au backend Node de créditer, confirmer ou rembourser la transaction ;
- réessayer les rappels backend en cas de panne réseau ;
- rapprocher périodiquement les intentions en attente et expirer les
  demandes de dépôt non payées (sans jamais créditer sans validation).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping

from .backend import BackendClient, BackendError
from .config import PaymentConfig
from .providers.base import (
    CollectionRequest,
    PayoutRequest,
    ProviderError,
    WebhookEvent,
    normalize_phone_number,
    parse_amount,
)
from .storage import PaymentStorage

FINAL_STATUSES = ("succeeded", "failed", "expired")
ACTIVE_STATUSES = ("initiated", "pending", "processing")


class PaymentServiceError(Exception):
    def __init__(
        self,
        message: str,
        *,
        code: str = "payments_error",
        status: int = 400,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.extra = extra or {}


class PaymentService:
    def __init__(
        self,
        *,
        storage: PaymentStorage,
        provider,
        backend: BackendClient,
        config: PaymentConfig,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.storage = storage
        self.provider = provider
        self.backend = backend
        self.config = config
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self.scheduler_running = False
        self._last_reconcile_started: datetime | None = None

    # --- Horloge -----------------------------------------------------------

    def now(self) -> datetime:
        current = self._clock()
        if current.tzinfo is None:
            current = current.replace(tzinfo=timezone.utc)
        return current.astimezone(timezone.utc)

    @staticmethod
    def _iso(value: datetime) -> str:
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).isoformat(timespec="seconds")

    @staticmethod
    def _parse_iso(value: Any) -> datetime | None:
        if not value:
            return None
        try:
            parsed = datetime.fromisoformat(str(value))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)

    def _event(self, intent_id: str, event_type: str, message: str | None = None, data: dict[str, Any] | None = None) -> None:
        self.storage.add_event(intent_id, event_type, message, data)

    # --- Sérialisation -----------------------------------------------------

    @staticmethod
    def _serialize_event(row: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "id": row.get("id"),
            "event": row.get("event_type"),
            "message": row.get("message"),
            "data": row.get("data") or {},
            "createdAt": row.get("created_at"),
        }

    def serialize_intent(
        self, intent: Mapping[str, Any], *, events: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        data = {
            "id": intent.get("id"),
            "reference": intent.get("reference"),
            "kind": intent.get("kind"),
            "transactionId": intent.get("transaction_id"),
            "userId": intent.get("user_id"),
            "amountGNF": int(intent.get("amount_gnf") or 0),
            "currency": intent.get("currency"),
            "phoneNumber": intent.get("phone_number"),
            "operator": intent.get("operator"),
            "provider": intent.get("provider"),
            "providerRef": intent.get("provider_ref"),
            "status": intent.get("status"),
            "failureCode": intent.get("failure_code"),
            "failureMessage": intent.get("failure_message"),
            "instructions": list(intent.get("instructions") or []),
            "paymentUrl": intent.get("payment_url"),
            "callbackStatus": intent.get("callback_status") or "none",
            "callbackAttempts": int(intent.get("callback_attempts") or 0),
            "callbackLastError": intent.get("callback_last_error"),
            "callbackDeliveredAt": intent.get("callback_delivered_at"),
            "createdAt": intent.get("created_at"),
            "updatedAt": intent.get("updated_at"),
            "expiresAt": intent.get("expires_at"),
            "completedAt": intent.get("completed_at"),
            "metadata": intent.get("metadata") or {},
        }
        if events is not None:
            data["events"] = [self._serialize_event(row) for row in events]
        return data

    @staticmethod
    def serialize_run(run: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "id": run.get("id"),
            "startedAt": run.get("started_at"),
            "finishedAt": run.get("finished_at"),
            "checked": int(run.get("checked") or 0),
            "updated": int(run.get("updated") or 0),
            "manualReview": int(run.get("manual_review") or 0),
            "errors": int(run.get("errors") or 0),
            "details": run.get("details") or [],
        }

    # --- Validation --------------------------------------------------------

    def _require_provider_ready(self, *, payout: bool = False) -> None:
        if not self.config.service_token:
            raise PaymentServiceError(
                "Service paiements non configuré : PAYMENTS_SERVICE_TOKEN manquant",
                code="payments_misconfigured",
                status=503,
            )
        if not self.provider.is_configured:
            raise PaymentServiceError(
                "Passerelle de paiement non configurée : "
                + ", ".join(self.provider.missing_config),
                code="provider_not_configured",
                status=503,
                extra={"missing": self.provider.missing_config},
            )
        if payout and self.provider.name == "orange_money" and not self.config.orange_payout_url:
            raise PaymentServiceError(
                "Décaissement automatique Orange Money non configuré "
                "(ORANGE_PAYOUT_URL manquant) : le retrait reste en validation manuelle.",
                code="payout_not_configured",
                status=503,
                extra={"missing": ["ORANGE_PAYOUT_URL"]},
            )

    @staticmethod
    def _normalize_operator(raw: Any, provider_name: str) -> str:
        text = str(raw or "").strip().lower()
        if "orange" in text:
            return "orange_money"
        if "mtn" in text:
            return "mtn_momo"
        cleaned = text.replace(" ", "_").replace("-", "_")
        if cleaned:
            return cleaned[:40]
        return "orange_money" if provider_name == "orange_money" else "sandbox"

    def _validate_request(self, payload: Any, *, kind: str) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise PaymentServiceError(
                "Corps de requête invalide", code="invalid_payload", status=400
            )
        transaction_id = str(payload.get("transactionId") or "").strip()
        user_id = str(payload.get("userId") or "").strip()
        if not transaction_id or len(transaction_id) > 128:
            raise PaymentServiceError(
                "transactionId manquant ou invalide", code="invalid_payload", status=400
            )
        if not user_id or len(user_id) > 128:
            raise PaymentServiceError(
                "userId manquant ou invalide", code="invalid_payload", status=400
            )
        amount = parse_amount(payload.get("amountGNF"))
        if amount is None or not (
            self.config.min_amount_gnf <= amount <= self.config.max_amount_gnf
        ):
            raise PaymentServiceError(
                "Montant GNF invalide", code="invalid_amount", status=400
            )
        currency = str(
            payload.get("currency")
            or ("GNF" if self.provider.name == "sandbox" else self.config.orange_currency)
        ).strip().upper()
        if currency not in self.config.allowed_currencies:
            raise PaymentServiceError(
                "Devise non prise en charge", code="invalid_currency", status=400
            )
        try:
            phone = normalize_phone_number(payload.get("phoneNumber"))
        except ValueError as error:
            raise PaymentServiceError(
                str(error), code="invalid_phone", status=400
            ) from error
        operator = self._normalize_operator(payload.get("operator"), self.provider.name)
        if self.provider.name == "orange_money" and operator != "orange_money":
            raise PaymentServiceError(
                "Seul Orange Money est disponible pour le paiement automatique",
                code="unsupported_operator",
                status=400,
            )
        return {
            "transaction_id": transaction_id,
            "user_id": user_id,
            "amount_gnf": amount,
            "currency": currency,
            "phone_number": phone,
            "operator": operator,
            "return_url": str(payload.get("returnUrl") or "").strip()[:500],
            "cancel_url": str(payload.get("cancelUrl") or "").strip()[:500],
            "kind": kind,
        }

    def _new_id(self, prefix: str) -> str:
        return f"{prefix}_{uuid.uuid4().hex}"

    def _new_reference(self, kind: str) -> str:
        prefix = "WL-DEP-" if kind == "deposit" else "WL-WDR-"
        for _ in range(5):
            candidate = prefix + uuid.uuid4().hex[:10].upper()
            if self.storage.get_intent_by_reference(candidate) is None:
                return candidate
        return prefix + uuid.uuid4().hex.upper()

    def _existing_for_transaction(
        self, *, transaction_id: str, kind: str, user_id: str, amount_gnf: int
    ) -> dict[str, Any] | None:
        existing = self.storage.get_intent_by_transaction(transaction_id)
        if existing is None:
            return None
        if (
            existing.get("kind") != kind
            or existing.get("user_id") != user_id
            or int(existing.get("amount_gnf") or 0) != amount_gnf
        ):
            raise PaymentServiceError(
                "Une intention de paiement différente existe déjà pour cette transaction",
                code="intent_conflict",
                status=409,
            )
        return existing

    # --- Création des intentions ------------------------------------------

    async def create_deposit(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        data = self._validate_request(dict(payload or {}), kind="deposit")
        existing = self._existing_for_transaction(
            transaction_id=data["transaction_id"],
            kind="deposit",
            user_id=data["user_id"],
            amount_gnf=data["amount_gnf"],
        )
        if existing is not None:
            return {"intent": existing, "duplicated": True}
        self._require_provider_ready(payout=False)
        now = self.now()
        expires_at = now + timedelta(seconds=self.config.collection_ttl_seconds)
        reference = self._new_reference("deposit")
        intent_id = self._new_id("pi")
        created, inserted = self.storage.create_intent(
            {
                "id": intent_id,
                "reference": reference,
                "kind": "deposit",
                "transaction_id": data["transaction_id"],
                "user_id": data["user_id"],
                "amount_gnf": data["amount_gnf"],
                "currency": data["currency"],
                "phone_number": data["phone_number"],
                "operator": data["operator"],
                "provider": self.provider.name,
                "status": "initiated",
                "instructions": [],
                "metadata": {
                    "returnUrl": data["return_url"] or None,
                    "cancelUrl": data["cancel_url"] or None,
                },
                "callback_status": "none",
                "created_at": self._iso(now),
                "updated_at": self._iso(now),
                "expires_at": self._iso(expires_at),
            }
        )
        if not inserted:
            existing = self._existing_for_transaction(
                transaction_id=data["transaction_id"],
                kind="deposit",
                user_id=data["user_id"],
                amount_gnf=data["amount_gnf"],
            )
            return {"intent": existing or created, "duplicated": True}
        self._event(
            created["id"],
            "created",
            "Intention de dépôt créée",
            {"reference": reference, "amountGNF": data["amount_gnf"]},
        )
        request = CollectionRequest(
            reference=reference,
            amount_gnf=data["amount_gnf"],
            currency=data["currency"],
            phone_number=data["phone_number"],
            user_id=data["user_id"],
            transaction_id=data["transaction_id"],
            return_url=data["return_url"],
            cancel_url=data["cancel_url"],
            notif_url=self.config.orange_notif_url,
            metadata={"operator": data["operator"]},
        )
        try:
            result = await self.provider.request_collection(request)
        except ProviderError as error:
            failure_message = error.message[:300]
            self.storage.update_intent(
                created["id"],
                status="failed",
                failure_code=error.code,
                failure_message=failure_message,
                completed_at=self._iso(self.now()),
                updated_at=self._iso(self.now()),
            )
            self._event(
                created["id"],
                "provider_error",
                failure_message,
                {
                    "code": error.code,
                    "retryable": error.retryable,
                    "uncertain": error.uncertain,
                },
            )
            return {
                "intent": self.storage.get_intent(created["id"]),
                "duplicated": False,
            }
        intent = await self._apply_provider_result(created, result, kind="deposit")
        return {"intent": intent, "duplicated": False}

    async def create_withdrawal(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        data = self._validate_request(dict(payload or {}), kind="withdrawal")
        existing = self._existing_for_transaction(
            transaction_id=data["transaction_id"],
            kind="withdrawal",
            user_id=data["user_id"],
            amount_gnf=data["amount_gnf"],
        )
        if existing is not None:
            return {"intent": existing, "duplicated": True}
        self._require_provider_ready(payout=True)
        now = self.now()
        reference = self._new_reference("withdrawal")
        intent_id = self._new_id("pi")
        created, inserted = self.storage.create_intent(
            {
                "id": intent_id,
                "reference": reference,
                "kind": "withdrawal",
                "transaction_id": data["transaction_id"],
                "user_id": data["user_id"],
                "amount_gnf": data["amount_gnf"],
                "currency": data["currency"],
                "phone_number": data["phone_number"],
                "operator": data["operator"],
                "provider": self.provider.name,
                "status": "initiated",
                "instructions": [],
                "metadata": {},
                "callback_status": "none",
                "created_at": self._iso(now),
                "updated_at": self._iso(now),
                "expires_at": None,
            }
        )
        if not inserted:
            existing = self._existing_for_transaction(
                transaction_id=data["transaction_id"],
                kind="withdrawal",
                user_id=data["user_id"],
                amount_gnf=data["amount_gnf"],
            )
            return {"intent": existing or created, "duplicated": True}
        self._event(
            created["id"],
            "created",
            "Intention de retrait créée",
            {"reference": reference, "amountGNF": data["amount_gnf"]},
        )
        request = PayoutRequest(
            reference=reference,
            amount_gnf=data["amount_gnf"],
            currency=data["currency"],
            phone_number=data["phone_number"],
            user_id=data["user_id"],
            transaction_id=data["transaction_id"],
            metadata={"operator": data["operator"]},
        )
        try:
            result = await self.provider.request_payout(request)
        except ProviderError as error:
            failure_message = error.message[:300]
            if error.retryable or error.uncertain:
                intent = await self._mark_manual_review(
                    created,
                    failure_message,
                    code=error.code,
                    event="provider_uncertain",
                )
                return {"intent": intent, "duplicated": False}
            intent = await self._fail_withdrawal(
                created,
                failure_code=error.code,
                failure_message=failure_message,
                event="provider_failed",
            )
            return {"intent": intent, "duplicated": False}
        intent = await self._apply_provider_result(created, result, kind="withdrawal")
        return {"intent": intent, "duplicated": False}

    async def _apply_provider_result(self, intent: Mapping[str, Any], result, *, kind: str) -> dict[str, Any] | None:
        now = self.now()
        merged_metadata = {
            **(intent.get("metadata") or {}),
            **(result.metadata or {}),
        }
        base_updates: dict[str, Any] = {
            "provider_ref": result.provider_ref or intent.get("provider_ref"),
            "provider_token": result.provider_token or intent.get("provider_token"),
            "payment_url": result.payment_url or intent.get("payment_url"),
            "instructions": list(result.instructions or intent.get("instructions") or []),
            "metadata": merged_metadata,
            "updated_at": self._iso(now),
        }
        if result.status == "succeeded":
            intent = self.storage.update_intent(intent["id"], **base_updates) or intent
            return await self._succeed(intent, event="provider_succeeded")
        if result.status == "failed":
            if kind == "withdrawal":
                intent = self.storage.update_intent(intent["id"], **base_updates) or intent
                return await self._fail_withdrawal(
                    intent,
                    failure_code=result.failure_code or "provider_failed",
                    failure_message=result.failure_message or "Retrait refusé par l'opérateur",
                    event="provider_failed",
                )
            self.storage.update_intent(
                intent["id"],
                status="failed",
                failure_code=result.failure_code or "provider_failed",
                failure_message=result.failure_message or "Paiement refusé par l'opérateur",
                completed_at=self._iso(now),
                **base_updates,
            )
            self._event(
                intent["id"],
                "provider_failed",
                result.failure_message or "Paiement refusé par l'opérateur",
                {"code": result.failure_code},
            )
            return self.storage.get_intent(intent["id"])
        if result.status == "manual_review":
            intent = self.storage.update_intent(intent["id"], **base_updates) or intent
            return await self._mark_manual_review(
                intent,
                result.failure_message or "Vérification manuelle requise",
                code=result.failure_code or "provider_manual_review",
                event="provider_manual_review",
            )
        status = "processing" if result.status == "processing" else "pending"
        self.storage.update_intent(
            intent["id"],
            status=status,
            **base_updates,
        )
        self._event(
            intent["id"],
            "provider_created" if kind == "deposit" else "provider_payout_created",
            "Paiement en attente de l'opérateur"
            if kind == "deposit"
            else "Décaissement transmis à l'opérateur",
            {"providerRef": result.provider_ref, "status": status},
        )
        return self.storage.get_intent(intent["id"])

    # --- Transitions -------------------------------------------------------

    async def _succeed(self, intent: Mapping[str, Any], *, event: str, message: str | None = None) -> dict[str, Any]:
        now = self.now()
        now_iso = self._iso(now)
        updated = self.storage.update_intent(
            intent["id"],
            status="succeeded",
            failure_code=None,
            failure_message=None,
            completed_at=now_iso,
            callback_status="pending",
            callback_attempts=0,
            callback_next_attempt_at=now_iso,
            callback_last_error=None,
            updated_at=now_iso,
        )
        self._event(
            intent["id"],
            event,
            message or "Paiement validé par l'opérateur",
            {"status": "succeeded"},
        )
        await self.deliver_callback(intent["id"])
        return self.storage.get_intent(intent["id"]) or updated or intent

    async def _fail_withdrawal(
        self,
        intent: Mapping[str, Any],
        *,
        failure_code: str,
        failure_message: str,
        event: str,
    ) -> dict[str, Any]:
        now_iso = self._iso(self.now())
        updated = self.storage.update_intent(
            intent["id"],
            status="failed",
            failure_code=failure_code,
            failure_message=failure_message[:300],
            completed_at=now_iso,
            callback_status="pending",
            callback_attempts=0,
            callback_next_attempt_at=now_iso,
            callback_last_error=None,
            updated_at=now_iso,
        )
        self._event(
            intent["id"],
            event,
            failure_message[:300],
            {"code": failure_code, "callback": "cancel"},
        )
        await self.deliver_callback(intent["id"])
        return self.storage.get_intent(intent["id"]) or updated or intent

    async def _fail_or_expire_deposit(
        self,
        intent: Mapping[str, Any],
        *,
        status: str,
        failure_code: str,
        failure_message: str,
        event: str,
    ) -> dict[str, Any]:
        now_iso = self._iso(self.now())
        updated = self.storage.update_intent(
            intent["id"],
            status=status,
            failure_code=failure_code,
            failure_message=failure_message[:300],
            completed_at=now_iso,
            callback_status="none",
            updated_at=now_iso,
        )
        self._event(
            intent["id"],
            event,
            failure_message[:300],
            {"code": failure_code, "status": status},
        )
        return self.storage.get_intent(intent["id"]) or updated or intent

    async def _mark_manual_review(
        self,
        intent: Mapping[str, Any],
        message: str,
        *,
        code: str,
        event: str = "manual_review",
    ) -> dict[str, Any]:
        now_iso = self._iso(self.now())
        metadata = dict(intent.get("metadata") or {})
        metadata["manualReview"] = {
            "code": code,
            "message": message[:300],
            "at": now_iso,
        }
        updates: dict[str, Any] = {
            "status": "manual_review",
            "failure_code": code,
            "failure_message": message[:300],
            "metadata": metadata,
            "updated_at": now_iso,
        }
        if intent.get("callback_status") == "pending":
            updates["callback_status"] = "none"
            updates["callback_next_attempt_at"] = None
        updated = self.storage.update_intent(intent["id"], **updates)
        self._event(intent["id"], event, message[:300], {"code": code})
        return self.storage.get_intent(intent["id"]) or updated or intent

    # --- Webhooks et événements opérateur ----------------------------------

    async def handle_webhook(
        self, provider_name: str, raw_body: bytes, headers: Mapping[str, str]
    ) -> dict[str, Any]:
        if provider_name != self.provider.name:
            raise PaymentServiceError(
                "Fournisseur de paiement inactif", code="unknown_provider", status=404
            )
        if not self.provider.verify_webhook(raw_body, headers):
            digest = hashlib.sha256(raw_body or b"").hexdigest()
            try:
                payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                if not isinstance(payload, dict):
                    payload = {}
            except (UnicodeDecodeError, ValueError):
                payload = {}
            self.storage.record_webhook(
                provider_name,
                f"invalid:{digest}",
                payload,
                signature_valid=False,
                result="invalid_signature",
            )
            raise PaymentServiceError(
                "Signature de webhook invalide",
                code="invalid_signature",
                status=401,
            )
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as error:
            raise PaymentServiceError(
                "Corps de webhook JSON invalide", code="invalid_webhook", status=400
            ) from error
        if not isinstance(payload, dict):
            raise PaymentServiceError(
                "Corps de webhook invalide", code="invalid_webhook", status=400
            )
        try:
            event = self.provider.parse_webhook(payload, raw_body)
        except ProviderError as error:
            raise PaymentServiceError(error.message, code=error.code, status=400) from error
        inserted = self.storage.record_webhook(
            provider_name,
            event.event_key,
            payload,
            signature_valid=True,
            result="received",
        )
        if not inserted:
            existing = self.storage.get_intent_by_reference(event.reference or "")
            return {
                "success": True,
                "duplicate": True,
                "result": "duplicate",
                "intent": self.serialize_intent(existing) if existing else None,
            }
        intent = self.storage.get_intent_by_reference(event.reference or "")
        if intent is None:
            self.storage.update_webhook(provider_name, event.event_key, result="unknown_intent")
            return {"success": True, "duplicate": False, "result": "unknown_intent"}
        self.storage.update_webhook(
            provider_name, event.event_key, result="processing", intent_id=intent["id"]
        )
        if intent.get("provider") != provider_name:
            self.storage.update_webhook(
                provider_name, event.event_key, result="provider_mismatch", intent_id=intent["id"]
            )
            return {"success": True, "duplicate": False, "result": "provider_mismatch"}
        outcome = await self._apply_event(intent, event, source="webhook")
        self.storage.update_webhook(
            provider_name,
            event.event_key,
            result=str(outcome.get("result") or "processed"),
            intent_id=intent["id"],
        )
        return {
            "success": True,
            "duplicate": False,
            "result": outcome.get("result"),
            "intent": self.serialize_intent(outcome["intent"]),
        }

    def _event_from_status(self, intent: Mapping[str, Any], status) -> WebhookEvent:
        return WebhookEvent(
            reference=intent.get("reference"),
            status=status.status,
            provider_ref=status.provider_ref or intent.get("provider_ref"),
            amount_gnf=status.amount_gnf,
            currency=status.currency,
            raw_status=status.raw_status,
            event_key=f"reconcile:{uuid.uuid4().hex}",
            message=status.message,
            metadata={},
        )

    async def _apply_event(
        self, intent: Mapping[str, Any], event: WebhookEvent, *, source: str
    ) -> dict[str, Any]:
        current_status = str(intent.get("status") or "initiated")
        kind = str(intent.get("kind") or "deposit")
        amount_ok = event.amount_gnf is None or int(event.amount_gnf) == int(
            intent.get("amount_gnf") or 0
        )
        currency_ok = (
            not event.currency
            or str(event.currency).upper() == str(intent.get("currency") or "GNF").upper()
        )
        if not amount_ok or not currency_ok:
            message = (
                f"Montant/devise du webhook incohérent "
                f"(attendu {intent.get('amount_gnf')} {intent.get('currency')}, "
                f"reçu {event.amount_gnf} {event.currency})"
            )
            if current_status in FINAL_STATUSES:
                self._event(
                    intent["id"],
                    "suspicious_event_ignored",
                    message,
                    {"source": source, "status": current_status},
                )
                return {"intent": intent, "result": "amount_mismatch_ignored"}
            refreshed = await self._mark_manual_review(
                intent, message, code="amount_mismatch", event="amount_mismatch"
            )
            return {"intent": refreshed, "result": "manual_review_amount_mismatch"}

        if event.status == "unknown":
            if current_status in FINAL_STATUSES:
                self._event(
                    intent["id"],
                    "unknown_event_ignored",
                    "Statut opérateur non reconnu",
                    {"source": source, "rawStatus": event.raw_status, "status": current_status},
                )
                return {"intent": intent, "result": "unknown_status_ignored"}
            refreshed = await self._mark_manual_review(
                intent,
                f"Statut opérateur non reconnu : {event.raw_status or 'inconnu'}",
                code="unknown_status",
                event="unknown_status",
            )
            return {"intent": refreshed, "result": "manual_review_unknown_status"}

        # Intentions déjà finales : gérer les doublons et les cas tardifs.
        if current_status == "succeeded":
            if event.status == "succeeded":
                self._event(
                    intent["id"],
                    "duplicate_success",
                    "Confirmation de succès déjà enregistrée",
                    {"source": source},
                )
                return {"intent": intent, "result": "ignored_already_succeeded"}
            self._event(
                intent["id"],
                "late_event_ignored",
                f"Événement {event.status} ignoré après succès",
                {"source": source},
            )
            return {"intent": intent, "result": "ignored_after_success"}

        if current_status in ("failed", "expired"):
            if event.status != "succeeded":
                return {"intent": intent, "result": "ignored_final"}
            if kind == "deposit":
                self._event(
                    intent["id"],
                    "late_success",
                    "Paiement confirmé par l'opérateur après expiration/échec",
                    {"source": source},
                )
                refreshed = await self._succeed(
                    intent,
                    event="late_success_recovered",
                    message="Paiement reçu tardivement : crédit en cours",
                )
                if refreshed.get("callback_status") == "failed":
                    refreshed = await self._mark_manual_review(
                        refreshed,
                        "Paiement reçu après annulation du dépôt : à traiter manuellement",
                        code="late_success_conflict",
                        event="late_success_conflict",
                    )
                    return {"intent": refreshed, "result": "manual_review_late_success_conflict"}
                if refreshed.get("callback_status") == "delivered":
                    return {"intent": refreshed, "result": "late_success_recovered"}
                return {"intent": refreshed, "result": "late_success_queued"}
            refreshed = await self._mark_manual_review(
                intent,
                "Décaissement confirmé après échec/remboursement : vérifier le solde du joueur",
                code="late_payout_success",
                event="late_payout_success",
            )
            return {"intent": refreshed, "result": "manual_review_late_payout"}

        if current_status == "manual_review":
            if event.status == "succeeded":
                refreshed = await self._succeed(
                    intent,
                    event="manual_review_recovered",
                    message="Paiement confirmé après revue",
                )
                if refreshed.get("callback_status") == "failed":
                    refreshed = await self._mark_manual_review(
                        refreshed,
                        "Conflit avec le backend lors de la récupération : vérifier manuellement",
                        code="callback_conflict",
                        event="manual_review_conflict",
                    )
                    return {"intent": refreshed, "result": "manual_review_conflict"}
                if refreshed.get("callback_status") == "delivered":
                    return {"intent": refreshed, "result": "recovered"}
                return {"intent": refreshed, "result": "recovery_queued"}
            self._event(
                intent["id"],
                "event_in_manual_review",
                f"Événement {event.status} reçu en revue manuelle",
                {"source": source, "rawStatus": event.raw_status},
            )
            return {"intent": intent, "result": "manual_review"}

        # États actifs : initiated / pending / processing.
        if event.status == "succeeded":
            base_updates: dict[str, Any] = {}
            if event.provider_ref:
                base_updates["provider_ref"] = event.provider_ref
            if base_updates:
                intent = self.storage.update_intent(intent["id"], **base_updates) or intent
            refreshed = await self._succeed(
                intent,
                event="provider_succeeded",
                message="Paiement validé par l'opérateur",
            )
            return {"intent": refreshed, "result": "succeeded"}

        if event.status in ("failed", "expired"):
            if kind == "withdrawal":
                if event.provider_ref:
                    intent = (
                        self.storage.update_intent(
                            intent["id"],
                            provider_ref=event.provider_ref,
                            updated_at=self._iso(self.now()),
                        )
                        or intent
                    )
                refreshed = await self._fail_withdrawal(
                    intent,
                    failure_code=f"provider_{event.status}",
                    failure_message=event.message
                    or (
                        "Délai de paiement opérateur dépassé"
                        if event.status == "expired"
                        else "Décaissement refusé par l'opérateur"
                    ),
                    event="provider_failed",
                )
                return {"intent": refreshed, "result": "withdrawal_failed"}
            refreshed = await self._fail_or_expire_deposit(
                intent,
                status=event.status,
                failure_code=f"provider_{event.status}",
                failure_message=event.message
                or (
                    "Demande de paiement expirée"
                    if event.status == "expired"
                    else "Paiement refusé par l'opérateur"
                ),
                event="provider_failed" if event.status == "failed" else "expired",
            )
            return {"intent": refreshed, "result": f"deposit_{event.status}"}

        # pending / processing
        new_status = "processing" if event.status == "processing" else "pending"
        updates: dict[str, Any] = {
            "status": new_status if current_status == "initiated" or new_status == "processing" else current_status,
            "updated_at": self._iso(self.now()),
        }
        if event.provider_ref and event.provider_ref != intent.get("provider_ref"):
            updates["provider_ref"] = event.provider_ref
        self.storage.update_intent(intent["id"], **updates)
        if current_status == "initiated" or new_status == "processing":
            self._event(
                intent["id"],
                "provider_update",
                f"Statut opérateur : {event.raw_status or new_status}",
                {"source": source, "status": event.status},
            )
        return {"intent": self.storage.get_intent(intent["id"]) or intent, "result": "pending"}

    # --- Rappels vers le backend Node --------------------------------------

    async def deliver_callback(self, intent_id: str) -> dict[str, Any] | None:
        intent = self.storage.get_intent(intent_id)
        if intent is None:
            return None
        if intent.get("callback_status") != "pending":
            return intent
        kind = str(intent.get("kind"))
        status = str(intent.get("status"))
        if status == "succeeded":
            action = "confirm"
        elif kind == "withdrawal" and status in ("failed", "expired"):
            action = "cancel"
        else:
            self.storage.update_intent(
                intent_id,
                callback_status="none",
                callback_next_attempt_at=None,
                updated_at=self._iso(self.now()),
            )
            return self.storage.get_intent(intent_id)

        attempts = int(intent.get("callback_attempts") or 0) + 1
        try:
            if action == "confirm":
                response = await self.backend.confirm_transaction(
                    str(intent["transaction_id"]),
                    kind=kind,
                    amount_gnf=int(intent["amount_gnf"]),
                    intent_id=str(intent["id"]),
                    reference=str(intent["reference"]),
                    provider_ref=intent.get("provider_ref"),
                )
            else:
                response = await self.backend.cancel_transaction(
                    str(intent["transaction_id"]),
                    kind=kind,
                    amount_gnf=int(intent["amount_gnf"]),
                    intent_id=str(intent["id"]),
                    reference=str(intent["reference"]),
                    reason=intent.get("failure_message")
                    or intent.get("failure_code")
                    or "Échec du décaissement",
                    provider_ref=intent.get("provider_ref"),
                )
        except BackendError as error:
            # Conflit : le backend a peut-être déjà été mis à jour manuellement
            # ou par un rappel précédent. On vérifie l'état réel avant de réessayer.
            if error.status == 409 or error.code in (
                "invalid_state",
                "state_conflict",
                "amount_mismatch",
                "kind_mismatch",
            ):
                current = None
                try:
                    current = await self.backend.get_transaction(str(intent["transaction_id"]))
                except BackendError:
                    current = None
                if current:
                    desired = "completed" if action == "confirm" else "cancelled"
                    opposite = "cancelled" if action == "confirm" else "completed"
                    if current.get("status") == desired:
                        now_iso = self._iso(self.now())
                        self.storage.update_intent(
                            intent_id,
                            callback_status="delivered",
                            callback_attempts=attempts,
                            callback_delivered_at=now_iso,
                            callback_next_attempt_at=None,
                            callback_last_error=None,
                            updated_at=now_iso,
                        )
                        self._event(
                            intent_id,
                            "backend_synced",
                            "Transaction déjà dans l'état attendu côté backend",
                            {"action": action, "backendStatus": current.get("status")},
                        )
                        return self.storage.get_intent(intent_id)
                    if current.get("status") == opposite:
                        now_iso = self._iso(self.now())
                        error_text = f"backend_{current.get('status')} ({error.code or 'conflict'})"
                        self.storage.update_intent(
                            intent_id,
                            callback_status="failed",
                            callback_attempts=attempts,
                            callback_next_attempt_at=None,
                            callback_last_error=error_text[:300],
                            updated_at=now_iso,
                        )
                        self._event(
                            intent_id,
                            "callback_conflict",
                            "Conflit entre l'agrégateur et le backend : vérification manuelle requise",
                            {
                                "action": action,
                                "backendStatus": current.get("status"),
                                "error": error.message,
                            },
                        )
                        return self.storage.get_intent(intent_id)
            error_text = f"{error.code or 'backend_error'}: {error.message}"[:300]
            now = self.now()
            now_iso = self._iso(now)
            if attempts >= self.config.callback_max_attempts:
                self.storage.update_intent(
                    intent_id,
                    callback_status="failed",
                    callback_attempts=attempts,
                    callback_next_attempt_at=None,
                    callback_last_error=error_text,
                    updated_at=now_iso,
                )
                self._event(
                    intent_id,
                    "callback_failed",
                    "Échec définitif du rappel au backend",
                    {"attempts": attempts, "error": error_text},
                )
            else:
                delay = min(
                    3600,
                    self.config.callback_retry_base_seconds * (2 ** (attempts - 1)),
                )
                next_at = self._iso(now + timedelta(seconds=delay))
                self.storage.update_intent(
                    intent_id,
                    callback_status="pending",
                    callback_attempts=attempts,
                    callback_next_attempt_at=next_at,
                    callback_last_error=error_text,
                    updated_at=now_iso,
                )
                self._event(
                    intent_id,
                    "callback_retry",
                    "Rappel backend échoué, nouvelle tentative planifiée",
                    {"attempts": attempts, "nextAttemptAt": next_at, "error": error_text},
                )
            return self.storage.get_intent(intent_id)

        now_iso = self._iso(self.now())
        backend_status = None
        if isinstance(response, dict) and isinstance(response.get("transaction"), dict):
            backend_status = response["transaction"].get("status")
        self.storage.update_intent(
            intent_id,
            callback_status="delivered",
            callback_attempts=attempts,
            callback_delivered_at=now_iso,
            callback_next_attempt_at=None,
            callback_last_error=None,
            updated_at=now_iso,
        )
        self._event(
            intent_id,
            "backend_confirmed" if action == "confirm" else "backend_cancelled",
            "Backend mis à jour"
            if action == "confirm"
            else "Transaction annulée et fonds rendus",
            {
                "action": action,
                "backendStatus": backend_status,
                "duplicated": bool(response.get("duplicated")) if isinstance(response, dict) else False,
            },
        )
        return self.storage.get_intent(intent_id)

    async def process_due_callbacks(self, limit: int = 50) -> int:
        due = self.storage.due_callbacks(self._iso(self.now()), limit=limit)
        for intent in due:
            try:
                await self.deliver_callback(str(intent["id"]))
            except Exception as error:  # pragma: no cover - filet de sécurité
                self._event(
                    str(intent["id"]),
                    "callback_retry",
                    f"Erreur inattendue du rappel : {error}"[:300],
                )
        return len(due)

    async def resend_callback(self, intent_id: str) -> dict[str, Any]:
        intent = self.storage.get_intent(intent_id)
        if intent is None:
            raise PaymentServiceError(
                "Intention de paiement inconnue", code="intent_not_found", status=404
            )
        status = intent.get("status")
        kind = intent.get("kind")
        applicable = status == "succeeded" or (
            kind == "withdrawal" and status in ("failed", "expired")
        )
        if not applicable:
            raise PaymentServiceError(
                "Aucun rappel backend n'est applicable pour ce statut",
                code="callback_not_applicable",
                status=409,
            )
        now_iso = self._iso(self.now())
        self.storage.update_intent(
            intent_id,
            callback_status="pending",
            callback_next_attempt_at=now_iso,
            updated_at=now_iso,
        )
        self._event(intent_id, "callback_requested", "Rappel backend demandé par l'administration")
        await self.deliver_callback(intent_id)
        return self.storage.get_intent(intent_id) or intent

    # --- Rapprochement -----------------------------------------------------

    async def _expire_deposit_if_needed(self, intent: Mapping[str, Any]) -> bool:
        if intent.get("kind") != "deposit":
            return False
        expires_at = self._parse_iso(intent.get("expires_at"))
        if expires_at is None or expires_at > self.now():
            return False
        await self._fail_or_expire_deposit(
            intent,
            status="expired",
            failure_code="expired",
            failure_message="Délai de paiement dépassé : demande expirée",
            event="expired",
        )
        return True

    async def reconcile_intent(self, intent_id: str, *, manual: bool = False) -> dict[str, Any]:
        intent = self.storage.get_intent(intent_id)
        if intent is None:
            raise PaymentServiceError(
                "Intention de paiement inconnue", code="intent_not_found", status=404
            )
        status = str(intent.get("status"))
        if status in FINAL_STATUSES:
            return intent
        if status == "manual_review":
            if manual:
                self._event(
                    intent_id,
                    "reconcile_requested",
                    "Rapprochement manuel demandé en revue manuelle",
                )
            # En revue manuelle, on interroge l'opérateur pour tenter une
            # récupération sur succès explicite, sans jamais rembourser à tort.
        try:
            remote = await self.provider.get_status(intent)
        except ProviderError as error:
            self._event(
                intent_id,
                "reconcile_error",
                error.message[:300],
                {"code": error.code},
            )
            if manual:
                raise PaymentServiceError(
                    f"Impossible d'interroger l'opérateur : {error.message}",
                    code=error.code,
                    status=502,
                ) from error
            raise
        if remote.status in ("succeeded", "failed", "expired"):
            self._event(
                intent_id,
                "reconcile_status",
                f"Statut opérateur : {remote.raw_status or remote.status}",
                {"source": "reconcile", "status": remote.status},
            )
            event = self._event_from_status(intent, remote)
            outcome = await self._apply_event(intent, event, source="reconcile")
            return outcome["intent"]
        if remote.status == "unknown":
            if manual:
                refreshed = await self._mark_manual_review(
                    intent,
                    f"Statut opérateur non reconnu : {remote.raw_status or 'inconnu'}",
                    code="unknown_status",
                    event="unknown_status",
                )
                return refreshed
            await self._expire_deposit_if_needed(intent)
            return self.storage.get_intent(intent_id) or intent
        if status == "manual_review":
            # Déjà en revue manuelle : on ne réécrit pas l'état tant que
            # l'opérateur ne fournit pas de statut final exploitable.
            if manual:
                self._event(
                    intent_id,
                    "reconcile_checked",
                    "Rapprochement manuel : toujours en revue manuelle",
                    {"remoteStatus": remote.status, "rawStatus": remote.raw_status},
                )
            return intent
        # pending / processing
        updates: dict[str, Any] = {"updated_at": self._iso(self.now())}
        if remote.provider_ref and remote.provider_ref != intent.get("provider_ref"):
            updates["provider_ref"] = remote.provider_ref
        if remote.status == "processing" and intent.get("status") == "initiated":
            updates["status"] = "processing"
        changed_ref = "provider_ref" in updates or "status" in updates
        if changed_ref:
            self.storage.update_intent(intent_id, **updates)
            self._event(
                intent_id,
                "reconcile_update",
                "Statut opérateur actualisé",
                {"status": remote.status, "rawStatus": remote.raw_status},
            )
            intent = self.storage.get_intent(intent_id) or intent
        if await self._expire_deposit_if_needed(intent):
            return self.storage.get_intent(intent_id) or intent
        created_at = self._parse_iso(intent.get("created_at"))
        if (
            intent.get("kind") == "withdrawal"
            and intent.get("status") in ACTIVE_STATUSES
            and created_at is not None
            and (self.now() - created_at).total_seconds()
            >= self.config.payout_review_after_seconds
        ):
            await self._mark_manual_review(
                intent,
                "Aucune confirmation de l'opérateur après le délai prévu : vérification manuelle requise",
                code="payout_unconfirmed",
                event="payout_unconfirmed",
            )
            return self.storage.get_intent(intent_id) or intent
        if manual:
            self._event(
                intent_id,
                "reconcile_checked",
                "Rapprochement manuel : paiement toujours en attente chez l'opérateur",
                {"remoteStatus": remote.status, "rawStatus": remote.raw_status},
            )
        return self.storage.get_intent(intent_id) or intent

    async def run_reconciliation(self, *, trigger: str = "scheduled") -> dict[str, Any]:
        run_id = self._new_id("rec")
        now = self.now()
        started_at = self._iso(now)
        self.storage.create_reconciliation_run(run_id, started_at)
        cutoff = self._iso(now - timedelta(seconds=self.config.reconcile_min_age_seconds))
        candidates: list[dict[str, Any]] = []
        seen: set[str] = set()
        for intent in self.storage.pending_for_reconcile(cutoff, limit=200):
            if intent["id"] not in seen:
                seen.add(intent["id"])
                candidates.append(intent)
        for intent in self.storage.expired_deposits(self._iso(now), limit=200):
            if intent["id"] not in seen:
                seen.add(intent["id"])
                candidates.append(intent)
        checked = 0
        updated = 0
        manual_review = 0
        errors = 0
        details: list[dict[str, Any]] = []
        for intent in candidates:
            checked += 1
            before = intent.get("status")
            try:
                after = await self.reconcile_intent(str(intent["id"]))
                after_status = after.get("status")
                if after_status != before:
                    updated += 1
                    if after_status == "manual_review":
                        manual_review += 1
                    if len(details) < 100:
                        details.append(
                            {
                                "intentId": intent["id"],
                                "reference": intent.get("reference"),
                                "from": before,
                                "to": after_status,
                            }
                        )
            except Exception as error:  # ProviderError ou autre
                errors += 1
                if len(details) < 100:
                    details.append(
                        {
                            "intentId": intent["id"],
                            "reference": intent.get("reference"),
                            "from": before,
                            "error": str(error)[:200],
                        }
                    )
        finished_at = self._iso(self.now())
        self.storage.finish_reconciliation_run(
            run_id,
            finished_at=finished_at,
            checked=checked,
            updated=updated,
            manual_review=manual_review,
            errors=errors,
            details=details,
        )
        runs = self.storage.list_reconciliation_runs(limit=1)
        return dict(runs[0]) if runs else {
            "id": run_id,
            "started_at": started_at,
            "finished_at": finished_at,
            "checked": checked,
            "updated": updated,
            "manual_review": manual_review,
            "errors": errors,
            "details": details,
        }

    async def scheduler_tick(self) -> None:
        await self.process_due_callbacks()
        now = self.now()
        if (
            self._last_reconcile_started is None
            or (now - self._last_reconcile_started).total_seconds()
            >= self.config.reconcile_interval_seconds
        ):
            self._last_reconcile_started = now
            await self.run_reconciliation(trigger="scheduled")

    # --- Sandbox -----------------------------------------------------------

    async def simulate_intent(self, intent_id_or_reference: str, outcome: str) -> dict[str, Any]:
        if self.provider.name != "sandbox":
            raise PaymentServiceError(
                "Simulation disponible uniquement en mode sandbox",
                code="sandbox_only",
                status=409,
            )
        normalized = str(outcome or "").strip().lower()
        if normalized not in ("success", "failed"):
            raise PaymentServiceError(
                "Issue simulée invalide (success ou failed)",
                code="invalid_outcome",
                status=400,
            )
        intent = self.storage.get_intent(intent_id_or_reference)
        if intent is None:
            intent = self.storage.get_intent_by_reference(intent_id_or_reference)
        if intent is None:
            raise PaymentServiceError(
                "Intention de paiement inconnue", code="intent_not_found", status=404
            )
        event_key = f"sim:{intent['id']}:{normalized}:{uuid.uuid4().hex[:10]}"
        payload = {
            "eventId": event_key,
            "order_id": intent["reference"],
            "status": "SUCCESS" if normalized == "success" else "FAILED",
            "amount": intent["amount_gnf"],
            "currency": intent["currency"],
            "txnid": intent.get("provider_ref") or f"sandbox-{intent['reference']}",
            "message": "Simulation sandbox",
        }
        self.storage.record_webhook(
            "sandbox",
            event_key,
            payload,
            signature_valid=True,
            result="simulated",
            intent_id=intent["id"],
        )
        event = WebhookEvent(
            reference=intent["reference"],
            status="succeeded" if normalized == "success" else "failed",
            provider_ref=payload["txnid"],
            amount_gnf=int(intent["amount_gnf"]),
            currency=intent["currency"],
            raw_status=payload["status"],
            event_key=event_key,
            message="Simulation sandbox",
            metadata=payload,
        )
        outcome_result = await self._apply_event(intent, event, source="sandbox")
        return outcome_result

    async def simulate_reference(self, reference: str, outcome: str) -> dict[str, Any]:
        intent = self.storage.get_intent_by_reference(reference)
        if intent is None:
            raise PaymentServiceError(
                "Intention de paiement inconnue", code="intent_not_found", status=404
            )
        return await self.simulate_intent(str(intent["id"]), outcome)

    def verify_sandbox_checkout(self, reference: str, token: str) -> bool:
        verify = getattr(self.provider, "verify_checkout_token", None)
        return bool(verify and verify(reference, token))

    # --- Lectures ----------------------------------------------------------

    async def status(self) -> dict[str, Any]:
        counts = self.storage.counts()
        last_run = self.storage.last_reconciliation_run()
        float_snapshot = None
        try:
            snapshot = await self.provider.get_float()
            if snapshot is not None:
                float_snapshot = {
                    "availableGNF": snapshot.available_gnf,
                    "currency": snapshot.currency,
                    "source": snapshot.source,
                }
        except Exception:
            float_snapshot = None
        summary = self.config.public_summary()
        ready = self.config.ready and self.provider.is_configured
        return {
            "success": True,
            "service": "winnerlife-payments",
            "ready": ready,
            "configErrors": self.config.validation_errors(),
            **summary,
            "schedulerRunning": self.scheduler_running,
            "counts": counts,
            "float": float_snapshot,
            "lastReconciliation": self.serialize_run(last_run) if last_run else None,
        }

    def list_intents(
        self,
        *,
        kind: str | None = None,
        status: str | None = None,
        callback_status: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> dict[str, Any]:
        result = self.storage.list_intents(
            kind=kind,
            status=status,
            callback_status=callback_status,
            limit=limit,
            offset=offset,
        )
        return {
            **result,
            "intents": [self.serialize_intent(item) for item in result["intents"]],
        }

    def get_intent_detail(self, intent_id: str) -> dict[str, Any]:
        intent = self.storage.get_intent(intent_id)
        if intent is None:
            raise PaymentServiceError(
                "Intention de paiement inconnue", code="intent_not_found", status=404
            )
        events = self.storage.list_events(intent_id, limit=100)
        return self.serialize_intent(intent, events=events)

    def list_reconciliation_runs(self, limit: int = 20) -> list[dict[str, Any]]:
        return [
            self.serialize_run(run)
            for run in self.storage.list_reconciliation_runs(limit=limit)
        ]
