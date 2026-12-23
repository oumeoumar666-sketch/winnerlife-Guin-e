"""Passerelles de paiement du service d'agrégation."""

from .base import (
    CollectionRequest,
    FloatSnapshot,
    PayoutRequest,
    ProviderError,
    ProviderNotConfigured,
    ProviderResult,
    ProviderStatus,
    WebhookEvent,
    normalize_phone_number,
    normalize_status,
    parse_amount,
)
from .orange_money import OrangeMoneyProvider
from .sandbox import SandboxProvider

__all__ = [
    "CollectionRequest",
    "FloatSnapshot",
    "OrangeMoneyProvider",
    "PayoutRequest",
    "ProviderError",
    "ProviderNotConfigured",
    "ProviderResult",
    "ProviderStatus",
    "SandboxProvider",
    "WebhookEvent",
    "build_provider",
    "normalize_phone_number",
    "normalize_status",
    "parse_amount",
]


def build_provider(config):
    """Construit la passerelle configurée (sandbox ou Orange Money)."""
    if config.provider == "orange_money":
        return OrangeMoneyProvider(config)
    return SandboxProvider(config)
