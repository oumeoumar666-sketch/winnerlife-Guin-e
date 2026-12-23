"""Connecteur Orange Money (API officielle, OAuth2 + webhooks signés).

Les URL et le format des requêtes sont configurables par variables
d'environnement car les contrats Orange Money varient selon le pays et le
produit souscrit (Web Payment, marchand, décaissement). Le connecteur ci-dessous
suit l'API Orange Money Web Payment v1 (jeton OAuth2 client_credentials,
création de paiement, consultation de statut) et un endpoint de décaissement
configurable.

Aucun secret n'est journalisé ni renvoyé dans les réponses.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import time
from typing import Any, Mapping

import httpx

from .base import (
    CollectionRequest,
    FloatSnapshot,
    PayoutRequest,
    ProviderError,
    ProviderNotConfigured,
    ProviderResult,
    ProviderStatus,
    WebhookEvent,
    extract_webhook_fields,
    normalize_status,
    parse_amount,
)


def _extract_message(payload: Any, fallback: str) -> str:
    if isinstance(payload, Mapping):
        for key in ("message", "error_description", "error", "detail", "description"):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:240]
            if isinstance(value, Mapping):
                nested = value.get("message") or value.get("error")
                if isinstance(nested, str) and nested.strip():
                    return nested.strip()[:240]
    return fallback


class OrangeMoneyProvider:
    name = "orange_money"
    mode = "live"

    def __init__(self, config, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.config = config
        self.transport = transport
        self._token: str | None = None
        self._token_expires_at = 0.0

    @property
    def is_configured(self) -> bool:
        return not self.config.orange_missing_config()

    @property
    def missing_config(self) -> list[str]:
        return self.config.orange_missing_config()

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=self.config.orange_timeout_seconds,
            transport=self.transport,
            follow_redirects=False,
        )

    async def _read_json(self, response: httpx.Response) -> dict[str, Any]:
        try:
            payload = response.json()
        except ValueError:
            return {}
        return payload if isinstance(payload, dict) else {}

    def _raise_for_status(
        self,
        response: httpx.Response,
        payload: dict[str, Any],
        *,
        operation: str,
        uncertain_on_5xx: bool = False,
    ) -> None:
        if 200 <= response.status_code < 300:
            return
        message = _extract_message(
            payload, f"Orange Money a répondu HTTP {response.status_code}"
        )
        if response.status_code == 429:
            raise ProviderError(
                "Orange Money limite les requêtes (réessayer plus tard)",
                code="provider_rate_limited",
                retryable=True,
                uncertain=False,
            )
        if response.status_code >= 500:
            raise ProviderError(
                f"Erreur Orange Money ({operation}) : {message}",
                code="provider_unavailable",
                retryable=True,
                uncertain=uncertain_on_5xx,
            )
        raise ProviderError(
            f"Orange Money a refusé l'opération ({operation}) : {message}",
            code="provider_rejected",
            retryable=False,
            uncertain=False,
        )

    async def _access_token(self) -> str:
        self._ensure_configured()
        now = time.monotonic()
        if self._token and now < self._token_expires_at:
            return self._token
        basic = base64.b64encode(
            f"{self.config.orange_client_id}:{self.config.orange_client_secret}".encode(
                "utf-8"
            )
        ).decode("ascii")
        try:
            async with self._client() as client:
                response = await client.post(
                    self.config.orange_token_url,
                    data={"grant_type": "client_credentials"},
                    headers={
                        "authorization": f"Basic {basic}",
                        "accept": "application/json",
                        "content-type": "application/x-www-form-urlencoded",
                    },
                )
        except httpx.TimeoutException as error:
            raise ProviderError(
                "Orange Money ne répond pas (jeton OAuth2, délai dépassé)",
                code="provider_timeout",
                retryable=True,
                uncertain=False,
            ) from error
        except httpx.HTTPError as error:
            raise ProviderError(
                "Orange Money injoignable (jeton OAuth2)",
                code="provider_unreachable",
                retryable=True,
                uncertain=False,
            ) from error
        payload = await self._read_json(response)
        self._raise_for_status(response, payload, operation="authentification")
        token = payload.get("access_token")
        if not isinstance(token, str) or not token:
            raise ProviderError(
                "Réponse OAuth2 Orange Money invalide (jeton absent)",
                code="provider_invalid_token",
                retryable=False,
                uncertain=False,
            )
        try:
            expires_in = int(payload.get("expires_in") or 3600)
        except (TypeError, ValueError):
            expires_in = 3600
        self._token = token
        self._token_expires_at = now + max(60, expires_in - 60)
        return token

    def _ensure_configured(self) -> None:
        missing = self.config.orange_missing_config()
        if missing:
            raise ProviderNotConfigured(
                "Orange Money n'est pas configuré : renseignez "
                + ", ".join(missing)
            )

    async def _authorized_request(
        self,
        method: str,
        url: str,
        *,
        operation: str,
        json_body: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        uncertain_on_5xx: bool = False,
    ) -> dict[str, Any]:
        self._ensure_configured()
        if not url:
            raise ProviderNotConfigured(
                f"Endpoint Orange Money manquant pour {operation}",
                code="provider_endpoint_missing",
            )
        token = await self._access_token()
        headers = {
            "authorization": f"Bearer {token}",
            "accept": "application/json",
        }
        try:
            async with self._client() as client:
                response = await client.request(
                    method,
                    url,
                    json=json_body,
                    params=params,
                    headers=headers,
                )
        except httpx.TimeoutException as error:
            raise ProviderError(
                f"Orange Money ne répond pas ({operation}, délai dépassé)",
                code="provider_timeout",
                retryable=True,
                uncertain=uncertain_on_5xx,
            ) from error
        except httpx.HTTPError as error:
            raise ProviderError(
                f"Orange Money injoignable ({operation})",
                code="provider_unreachable",
                retryable=True,
                uncertain=uncertain_on_5xx,
            ) from error
        payload = await self._read_json(response)
        if response.status_code == 401:
            self._token = None
        self._raise_for_status(
            response,
            payload,
            operation=operation,
            uncertain_on_5xx=uncertain_on_5xx,
        )
        return payload

    @staticmethod
    def _first(payload: Mapping[str, Any], keys: tuple[str, ...]) -> Any:
        for key in keys:
            value = payload.get(key)
            if value not in (None, ""):
                return value
        return None

    async def request_collection(self, req: CollectionRequest) -> ProviderResult:
        body = {
            "merchant_key": self.config.orange_merchant_key,
            "currency": req.currency or self.config.orange_currency,
            "order_id": req.reference,
            "reference": req.reference,
            "amount": int(req.amount_gnf),
            "return_url": req.return_url or self.config.orange_return_url,
            "cancel_url": req.cancel_url or self.config.orange_cancel_url,
            "notif_url": req.notif_url or self.config.orange_notif_url,
            "lang": "fr",
        }
        payload = await self._authorized_request(
            "POST",
            self.config.orange_collection_url,
            operation="création du paiement",
            json_body=body,
            uncertain_on_5xx=False,
        )
        raw_status = self._first(
            payload, ("status", "transaction_status", "payment_status", "state")
        )
        status = normalize_status(raw_status) if raw_status is not None else "pending"
        provider_token = self._first(
            payload,
            ("pay_token", "payment_token", "notif_token", "token", "payToken"),
        )
        provider_ref = self._first(
            payload, ("txnid", "transaction_id", "transactionId", "provider_ref")
        )
        payment_url = self._first(
            payload,
            (
                "payment_url",
                "pay_url",
                "paymentUrl",
                "payUrl",
                "redirect_url",
                "checkout_url",
                "url",
            ),
        )
        message = self._first(payload, ("message", "description"))
        if status not in ("succeeded", "failed", "expired"):
            if not payment_url:
                raise ProviderError(
                    "Réponse Orange Money incomplète : lien de paiement absent",
                    code="provider_invalid_response",
                    retryable=False,
                    uncertain=False,
                )
            status = "pending"
        if status == "failed":
            return ProviderResult(
                status="failed",
                provider_ref=str(provider_ref) if provider_ref else None,
                failure_code="provider_rejected",
                failure_message=str(message or "Paiement refusé par Orange Money")[:240],
                metadata={"rawStatus": raw_status},
            )
        return ProviderResult(
            status="succeeded" if status == "succeeded" else "pending",
            provider_ref=str(provider_ref) if provider_ref else None,
            provider_token=str(provider_token) if provider_token else None,
            payment_url=str(payment_url) if payment_url else None,
            instructions=[
                "Ouvrez la page de paiement Orange Money pour confirmer le débit.",
                "Saisissez votre code secret uniquement dans l'interface Orange Money.",
                "Le portefeuille sera crédité automatiquement après confirmation de l'opérateur.",
            ],
            metadata={"rawStatus": raw_status},
        )

    async def request_payout(self, req: PayoutRequest) -> ProviderResult:
        if not self.config.orange_payout_url:
            raise ProviderNotConfigured(
                "Endpoint Orange Money de décaissement non configuré (ORANGE_PAYOUT_URL)",
                code="payout_not_configured",
            )
        body = {
            "merchant_key": self.config.orange_merchant_key,
            "currency": req.currency or self.config.orange_currency,
            "order_id": req.reference,
            "reference": req.reference,
            "amount": int(req.amount_gnf),
            "phone_number": req.phone_number,
            "notif_url": self.config.orange_notif_url,
        }
        payload = await self._authorized_request(
            "POST",
            self.config.orange_payout_url,
            operation="décaissement",
            json_body=body,
            uncertain_on_5xx=True,
        )
        raw_status = self._first(
            payload, ("status", "transaction_status", "payout_status", "state")
        )
        status = normalize_status(raw_status) if raw_status is not None else "processing"
        provider_ref = self._first(
            payload,
            ("txnid", "transaction_id", "transactionId", "payout_id", "provider_ref"),
        )
        message = self._first(payload, ("message", "description"))
        if status == "unknown":
            status = "processing"
        if status == "failed":
            return ProviderResult(
                status="failed",
                provider_ref=str(provider_ref) if provider_ref else None,
                failure_code="provider_rejected",
                failure_message=str(message or "Décaissement refusé par Orange Money")[:240],
                metadata={"rawStatus": raw_status},
            )
        if status == "succeeded":
            return ProviderResult(
                status="succeeded",
                provider_ref=str(provider_ref) if provider_ref else None,
                metadata={"rawStatus": raw_status},
            )
        return ProviderResult(
            status="processing",
            provider_ref=str(provider_ref) if provider_ref else None,
            metadata={"rawStatus": raw_status},
        )

    async def get_status(self, intent: Mapping[str, Any]) -> ProviderStatus:
        self._ensure_configured()
        if not self.config.orange_status_url:
            raise ProviderNotConfigured(
                "Endpoint Orange Money de statut non configuré (ORANGE_STATUS_URL)",
                code="status_not_configured",
            )
        params = {
            "order_id": intent.get("reference"),
            "amount": int(intent.get("amount_gnf") or 0),
        }
        if intent.get("provider_token"):
            params["pay_token"] = intent.get("provider_token")
        if self.config.orange_status_method == "GET":
            payload = await self._authorized_request(
                "GET",
                self.config.orange_status_url,
                operation="consultation de statut",
                params=params,
                uncertain_on_5xx=False,
            )
        else:
            payload = await self._authorized_request(
                "POST",
                self.config.orange_status_url,
                operation="consultation de statut",
                json_body=params,
                uncertain_on_5xx=False,
            )
        raw_status = self._first(
            payload,
            (
                "status",
                "transaction_status",
                "transactionStatus",
                "payment_status",
                "payout_status",
                "state",
            ),
        )
        status = normalize_status(raw_status) if raw_status is not None else "unknown"
        provider_ref = self._first(
            payload,
            ("txnid", "transaction_id", "transactionId", "payout_id", "provider_ref"),
        )
        amount = parse_amount(
            self._first(
                payload,
                ("amount", "transaction_amount", "transactionAmount", "montant"),
            )
        )
        currency_raw = self._first(payload, ("currency", "devise"))
        message = self._first(payload, ("message", "description", "reason"))
        return ProviderStatus(
            status=status,
            provider_ref=str(provider_ref) if provider_ref else None,
            amount_gnf=amount,
            currency=str(currency_raw).strip().upper() if currency_raw else None,
            raw_status=str(raw_status) if raw_status is not None else None,
            message=str(message)[:240] if message else None,
            metadata={"payload": payload},
        )

    def verify_webhook(self, raw_body: bytes, headers: Mapping[str, str]) -> bool:
        secret = self.config.orange_webhook_secret
        if not secret:
            return False
        lowered = {key.lower(): value for key, value in headers.items()}
        provided = str(
            lowered.get(self.config.orange_signature_header.lower()) or ""
        ).strip()
        if not provided:
            return False
        if "=" in provided:
            prefix, _, value = provided.partition("=")
            if prefix.lower() in ("sha256", "hmac-sha256", "hmac_sha256"):
                provided = value.strip()
        expected = hmac.new(
            secret.encode("utf-8"), raw_body, hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(provided.lower(), expected.lower())

    def parse_webhook(
        self, payload: Mapping[str, Any], raw_body: bytes = b""
    ) -> WebhookEvent:
        fields = extract_webhook_fields(payload, raw_body)
        reference = fields.get("reference")
        if not reference:
            raise ProviderError(
                "Webhook Orange Money sans référence de commande",
                code="invalid_webhook",
                retryable=False,
            )
        return WebhookEvent(
            reference=reference,
            status=fields["status"],
            provider_ref=fields.get("provider_ref"),
            amount_gnf=fields.get("amount_gnf"),
            currency=fields.get("currency"),
            raw_status=fields.get("raw_status"),
            event_key=str(fields.get("event_key") or ""),
            message=fields.get("message"),
            metadata=fields.get("metadata") or {},
        )

    async def get_float(self) -> FloatSnapshot | None:
        if not self.config.orange_balance_url:
            return None
        try:
            payload = await self._authorized_request(
                "GET",
                self.config.orange_balance_url,
                operation="solde marchand",
                uncertain_on_5xx=False,
            )
        except ProviderError:
            return None
        amount = parse_amount(
            self._first(
                payload,
                (
                    "available_balance",
                    "availableBalance",
                    "balance",
                    "solde",
                    "solde_disponible",
                ),
            )
        )
        currency_raw = self._first(payload, ("currency", "devise"))
        return FloatSnapshot(
            available_gnf=amount,
            currency=str(currency_raw or "GNF").strip().upper(),
            source="orange_money",
            raw=payload,
        )


__all__ = ["OrangeMoneyProvider", "parse_amount"]
