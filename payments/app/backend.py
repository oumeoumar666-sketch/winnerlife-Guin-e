"""Client interne du service paiements vers le backend Node WinnerLife.

Le backend Node reste l'unique autorité du portefeuille : le service ne touche
jamais aux soldes directement. Il demande la confirmation (dépôt crédité ou
retrait payé) ou l'annulation/remboursement d'une transaction via des routes
internes protégées par `PAYMENTS_SERVICE_TOKEN`.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

import httpx


class BackendError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        status: int | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.message = message


class BackendClient:
    def __init__(
        self,
        *,
        base_url: str = "http://127.0.0.1:3000",
        service_token: str | None = None,
        timeout_seconds: float = 20.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        base = str(base_url or "").strip().rstrip("/")
        if base.lower().endswith("/api"):
            base = base[:-4].rstrip("/")
        self.base_url = base
        self.service_token = (service_token or "").strip()
        self.timeout_seconds = timeout_seconds
        self.transport = transport

    def _headers(self) -> dict[str, str]:
        headers = {"accept": "application/json"}
        if self.service_token:
            headers["authorization"] = f"Bearer {self.service_token}"
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self.base_url:
            raise BackendError("BACKEND_URL manquant")
        url = f"{self.base_url}/api{path}"
        try:
            async with httpx.AsyncClient(
                timeout=self.timeout_seconds,
                transport=self.transport,
                follow_redirects=True,
            ) as client:
                response = await client.request(
                    method,
                    url,
                    json=body,
                    headers=self._headers(),
                )
        except httpx.TimeoutException as error:
            raise BackendError(
                "Le backend WinnerLife ne répond pas (délai dépassé)"
            ) from error
        except httpx.HTTPError as error:
            raise BackendError(f"Backend WinnerLife injoignable : {error}") from error

        payload: dict[str, Any] = {}
        try:
            decoded = response.json()
            if isinstance(decoded, dict):
                payload = decoded
        except ValueError:
            payload = {}

        if response.status_code < 200 or response.status_code >= 300 or payload.get(
            "success"
        ) is False:
            message = str(
                payload.get("error")
                or f"Le backend a répondu HTTP {response.status_code}"
            )
            raise BackendError(
                message,
                code=payload.get("code"),
                status=response.status_code,
            )
        return payload

    async def ping(self) -> dict[str, Any]:
        if not self.base_url:
            raise BackendError("BACKEND_URL manquant")
        try:
            async with httpx.AsyncClient(
                timeout=min(self.timeout_seconds, 8.0),
                transport=self.transport,
                follow_redirects=True,
            ) as client:
                response = await client.get(f"{self.base_url}/api/health")
        except httpx.HTTPError as error:
            raise BackendError(f"Backend WinnerLife injoignable : {error}") from error
        if response.status_code != 200:
            raise BackendError(
                f"Le backend a répondu HTTP {response.status_code}",
                status=response.status_code,
            )
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        return payload if isinstance(payload, dict) else {}

    async def get_transaction(self, transaction_id: str) -> dict[str, Any]:
        payload = await self._request(
            "GET",
            f"/internal/payments/transactions/{quote(transaction_id, safe='')}",
        )
        transaction = payload.get("transaction")
        return transaction if isinstance(transaction, dict) else {}

    async def confirm_transaction(
        self,
        transaction_id: str,
        *,
        kind: str,
        amount_gnf: int,
        intent_id: str,
        reference: str,
        provider_ref: str | None = None,
    ) -> dict[str, Any]:
        return await self._request(
            "POST",
            f"/internal/payments/transactions/{quote(transaction_id, safe='')}/confirm",
            body={
                "kind": kind,
                "amountGNF": int(amount_gnf),
                "intentId": intent_id,
                "reference": reference,
                "providerRef": provider_ref,
            },
        )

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
    ) -> dict[str, Any]:
        return await self._request(
            "POST",
            f"/internal/payments/transactions/{quote(transaction_id, safe='')}/cancel",
            body={
                "kind": kind,
                "amountGNF": int(amount_gnf),
                "intentId": intent_id,
                "reference": reference,
                "providerRef": provider_ref,
                "reason": reason,
            },
        )
