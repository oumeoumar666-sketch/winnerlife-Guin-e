"""Passerelle sandbox : simule Orange Money sans mouvement d'argent réel.

Elle sert à développer et tester tout le parcours (dépôt, retrait, webhook,
rapprochement) avant l'ouverture des accès API officiels. Le lien de paiement
pointe vers une page de validation locale signée.
"""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any, Mapping
from urllib.parse import quote

from .base import (
    CollectionRequest,
    FloatSnapshot,
    PayoutRequest,
    ProviderError,
    ProviderResult,
    ProviderStatus,
    WebhookEvent,
    extract_webhook_fields,
    normalize_status,
)


class SandboxProvider:
    name = "sandbox"
    mode = "sandbox"

    def __init__(self, config) -> None:
        self.config = config
        self.public_url = config.public_url.rstrip("/")
        self.webhook_secret = config.sandbox_webhook_secret

    @property
    def is_configured(self) -> bool:
        return True

    @property
    def missing_config(self) -> list[str]:
        return []

    def checkout_token(self, reference: str) -> str:
        return hmac.new(
            self.webhook_secret.encode("utf-8"),
            f"sandbox-checkout:{reference}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()[:40]

    def verify_checkout_token(self, reference: str, token: str) -> bool:
        expected = self.checkout_token(reference)
        return hmac.compare_digest(str(token or ""), expected)

    def checkout_url(self, reference: str) -> str:
        token = self.checkout_token(reference)
        return f"{self.public_url}/sandbox/checkout/{quote(reference)}?token={token}"

    async def request_collection(self, req: CollectionRequest) -> ProviderResult:
        return ProviderResult(
            status="pending",
            provider_ref=f"sandbox-{req.reference}",
            payment_url=self.checkout_url(req.reference),
            instructions=[
                "Paiement en mode test (sandbox) : aucun argent réel n'est débité.",
                "Ouvrez la page de paiement sécurisée et validez ou refusez le paiement simulé.",
                "Le portefeuille sera crédité automatiquement dès la validation.",
            ],
            metadata={"sandbox": True},
        )

    async def request_payout(self, req: PayoutRequest) -> ProviderResult:
        outcome = self.config.sandbox_payout_outcome
        provider_ref = f"sandbox-payout-{req.reference}"
        if outcome == "success":
            return ProviderResult(
                status="succeeded",
                provider_ref=provider_ref,
                instructions=["Retrait sandbox accepté immédiatement."],
                metadata={"sandbox": True},
            )
        if outcome == "failed":
            return ProviderResult(
                status="failed",
                provider_ref=provider_ref,
                failure_code="sandbox_failed",
                failure_message="Retrait sandbox refusé (simulation).",
                metadata={"sandbox": True},
            )
        return ProviderResult(
            status="processing",
            provider_ref=provider_ref,
            instructions=[
                "Retrait sandbox en attente : validez-le depuis Gestion WinnerLife "
                "(Paiements → Agrégateur)."
            ],
            metadata={"sandbox": True},
        )

    async def get_status(self, intent: Mapping[str, Any]) -> ProviderStatus:
        # Pas de statut externe en sandbox : seules les simulations et les
        # webhooks changent l'état. On renvoie donc l'état courant.
        return ProviderStatus(
            status=str(intent.get("status") or "pending"),
            provider_ref=intent.get("provider_ref"),
            amount_gnf=int(intent.get("amount_gnf") or 0) or None,
            currency=intent.get("currency") or "GNF",
            raw_status="sandbox",
            message="Statut sandbox local",
        )

    def verify_webhook(self, raw_body: bytes, headers: Mapping[str, str]) -> bool:
        lowered = {key.lower(): value for key, value in headers.items()}
        provided = str(lowered.get("x-sandbox-signature") or "").strip()
        if provided.lower().startswith("sha256="):
            provided = provided[7:]
        if not provided:
            return False
        expected = hmac.new(
            self.webhook_secret.encode("utf-8"), raw_body, hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(provided.lower(), expected.lower())

    def parse_webhook(
        self, payload: Mapping[str, Any], raw_body: bytes = b""
    ) -> WebhookEvent:
        fields = extract_webhook_fields(payload, raw_body)
        reference = fields.get("reference")
        if not reference:
            raise ProviderError(
                "Webhook sandbox sans référence de commande",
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
        return FloatSnapshot(
            available_gnf=int(self.config.sandbox_float_gnf),
            currency="GNF",
            source="sandbox",
        )


__all__ = ["SandboxProvider", "json", "normalize_status"]
