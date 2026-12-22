"""Client du backend Node WinnerLife pour le service IA.

Toutes les écritures passent par les routes d'administration existantes avec
l'en-tête `x-admin-actor` déclarant l'IA. Le backend applique ses propres
règles (cotes figées, fermeture des paris, plafonds, règlement idempotent).
"""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

import httpx

DEFAULT_ACTOR = "IA WinnerLife"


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
        admin_token: str | None = None,
        actor: str = DEFAULT_ACTOR,
        timeout_seconds: float = 20.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = str(base_url or "").rstrip("/")
        self.admin_token = admin_token or ""
        self.actor = actor or DEFAULT_ACTOR
        self.timeout_seconds = timeout_seconds
        self.transport = transport

    def _headers(self) -> dict[str, str]:
        headers = {
            "accept": "application/json",
            "x-admin-actor": quote(self.actor, safe=""),
        }
        if self.admin_token:
            headers["x-admin-token"] = self.admin_token
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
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
                    params=params,
                    json=body,
                    headers=self._headers(),
                )
        except httpx.HTTPError as error:
            raise BackendError(f"Backend injoignable : {error}") from error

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
        """Vérifie que le backend répond (sans authentification)."""
        url = f"{self.base_url}/api/health"
        try:
            async with httpx.AsyncClient(
                timeout=min(self.timeout_seconds, 8.0),
                transport=self.transport,
                follow_redirects=True,
            ) as client:
                response = await client.get(url)
        except httpx.HTTPError as error:
            raise BackendError(f"Backend injoignable : {error}") from error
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

    async def list_matches(
        self, *, status: str = "all", limit: int = 100
    ) -> list[dict[str, Any]]:
        payload = await self._request(
            "GET",
            "/admin/football/matches",
            params={"status": status, "limit": limit},
        )
        matches = payload.get("matches")
        if not isinstance(matches, list):
            return []
        return [item for item in matches if isinstance(item, dict)]

    async def import_match(self, payload: dict[str, Any]) -> dict[str, Any]:
        return await self._request(
            "POST", "/admin/football/matches/import", body=payload
        )

    async def set_live(
        self,
        match_id: str,
        *,
        home_goals: int,
        away_goals: int,
        minute: int | None = None,
        period: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "homeGoals": home_goals,
            "awayGoals": away_goals,
        }
        if minute is not None:
            body["minute"] = minute
        if period:
            body["period"] = period
        return await self._request(
            "POST", f"/admin/football/matches/{match_id}/live", body=body
        )

    async def close_match(self, match_id: str) -> dict[str, Any]:
        return await self._request(
            "POST", f"/admin/football/matches/{match_id}/close", body={}
        )

    async def settle_match(
        self, match_id: str, *, home_goals: int, away_goals: int
    ) -> dict[str, Any]:
        return await self._request(
            "POST",
            f"/admin/football/matches/{match_id}/settle",
            body={"homeGoals": home_goals, "awayGoals": away_goals},
        )

    async def cancel_match(self, match_id: str, *, reason: str) -> dict[str, Any]:
        return await self._request(
            "POST",
            f"/admin/football/matches/{match_id}/cancel",
            body={"reason": reason},
        )
