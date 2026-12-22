"""API HTTP du service IA autonome (FastAPI).

Exposée uniquement au backend Node (réseau local), protégée par un jeton de
service `AI_SERVICE_TOKEN` (en-tête `Authorization: Bearer ...`). Gestion
WinnerLife ne parle jamais directement à ce service : il passe par les routes
`/api/admin/ai/*` du backend, qui auditent chaque action.
"""

from __future__ import annotations

import hmac
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request

from . import __version__
from .backend import BackendClient
from .config import AiConfig, ConfigError
from .engine import AiEngine
from .espn import EspnClient
from .storage import AiStorage

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "ai.sqlite3"


class ConfigStore:
    """Configuration du service, conservée en SQLite et mise en cache."""

    def __init__(self, storage: AiStorage) -> None:
        self._storage = storage
        saved = storage.load_config()
        config: AiConfig | None = None
        if isinstance(saved, dict):
            try:
                config = AiConfig.from_dict(saved)
            except ConfigError:
                config = None
        if config is None:
            try:
                config = AiConfig.from_env()
            except ConfigError:
                config = AiConfig()
            storage.save_config(config.to_dict())
        self._config = config

    def get(self) -> AiConfig:
        return self._config

    def update(self, patch: dict[str, Any], *, actor: str = "admin") -> AiConfig:
        if not isinstance(patch, dict):
            raise ConfigError("Configuration IA invalide")
        updated = AiConfig.from_dict(self._config.to_dict())
        updated.apply(patch, actor=actor)
        self._storage.save_config(updated.to_dict())
        self._config = updated
        return updated


def create_app(
    *,
    storage: AiStorage | None = None,
    config_store: ConfigStore | None = None,
    engine: AiEngine | None = None,
    start_loop: bool | None = None,
) -> FastAPI:
    storage = storage or AiStorage(os.getenv("AI_DB_PATH") or DEFAULT_DB_PATH)
    config_store = config_store or ConfigStore(storage)
    if engine is None:
        engine = AiEngine(
            storage=storage,
            load_config=config_store.get,
            source=EspnClient(
                timeout_seconds=float(os.getenv("AI_SOURCE_TIMEOUT_SECONDS", "15"))
            ),
            backend=BackendClient(
                base_url=os.getenv("BACKEND_URL", "http://127.0.0.1:3000"),
                admin_token=os.getenv("ADMIN_TOKEN"),
                timeout_seconds=float(os.getenv("BACKEND_TIMEOUT_SECONDS", "20")),
            ),
        )
    service_token = os.getenv("AI_SERVICE_TOKEN", "").strip()
    if start_loop is None:
        start_loop = os.getenv("AI_DISABLE_SCHEDULER", "").strip().lower() not in (
            "1",
            "true",
            "yes",
        )

    def require_service_token(
        authorization: str | None = Header(default=None),
    ) -> None:
        if not service_token:
            return
        expected = f"Bearer {service_token}"
        provided = authorization or ""
        if not hmac.compare_digest(provided, expected):
            raise HTTPException(
                status_code=401,
                detail={
                    "code": "unauthorized",
                    "error": "Jeton de service IA invalide ou absent",
                },
            )

    def bad_request(error: ConfigError) -> HTTPException:
        return HTTPException(
            status_code=400,
            detail={"code": error.code, "error": error.message},
        )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if start_loop:
            engine.start()
        try:
            yield
        finally:
            await engine.stop()
            storage.close()

    app = FastAPI(
        title="WinnerLife — IA autonome",
        version=__version__,
        lifespan=lifespan,
    )
    app.state.storage = storage
    app.state.config_store = config_store
    app.state.engine = engine

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "winnerlife-ai",
            "version": __version__,
        }

    @app.get("/status", dependencies=[Depends(require_service_token)])
    async def status() -> dict[str, Any]:
        return engine.status(config_store.get())

    @app.get("/config", dependencies=[Depends(require_service_token)])
    async def get_config() -> dict[str, Any]:
        config = config_store.get()
        return {
            "success": True,
            "config": config.to_public(),
            "updatedAt": config.updated_at,
            "updatedBy": config.updated_by,
        }

    @app.patch("/config", dependencies=[Depends(require_service_token)])
    async def update_config(request: Request, body: dict[str, Any]) -> dict[str, Any]:
        try:
            config = config_store.update(body or {}, actor="admin")
        except ConfigError as error:
            raise bad_request(error) from None
        keys = sorted(
            key
            for key in (body or {})
            if key not in ("version", "leagueLabels", "availableLeagues")
        )
        storage.log_action(
            "config_update",
            "ok",
            "Réglages IA mis à jour : " + ", ".join(keys),
            details={"fields": keys},
        )
        engine.wake()
        return {
            "success": True,
            "config": config.to_public(),
            "updatedAt": config.updated_at,
            "updatedBy": config.updated_by,
        }

    @app.post("/pause", dependencies=[Depends(require_service_token)])
    async def pause() -> dict[str, Any]:
        try:
            config = config_store.update({"paused": True}, actor="admin")
        except ConfigError as error:
            raise bad_request(error) from None
        storage.log_action("pause", "ok", "IA mise en pause par l'administration")
        engine.wake()
        return {
            "success": True,
            "paused": config.paused,
            "updatedAt": config.updated_at,
        }

    @app.post("/resume", dependencies=[Depends(require_service_token)])
    async def resume() -> dict[str, Any]:
        try:
            config = config_store.update({"paused": False}, actor="admin")
        except ConfigError as error:
            raise bad_request(error) from None
        storage.log_action("resume", "ok", "IA reprise par l'administration")
        engine.wake()
        return {
            "success": True,
            "paused": config.paused,
            "updatedAt": config.updated_at,
        }

    @app.post("/run", dependencies=[Depends(require_service_token)])
    async def run() -> dict[str, Any]:
        started = engine.request_cycle(trigger="manual")
        return {
            "success": True,
            "started": started,
            "running": engine.busy,
        }

    @app.get("/actions", dependencies=[Depends(require_service_token)])
    async def actions(
        limit: int = Query(default=50, ge=1, le=200),
        action: str | None = Query(default=None),
        success: str | None = Query(default=None),
    ) -> dict[str, Any]:
        return storage.list_actions(
            limit=limit, action=action, success=success
        )

    @app.get("/events", dependencies=[Depends(require_service_token)])
    async def events(
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        return storage.list_events(limit=limit)

    return app


app = create_app()
