"""API HTTP du service d'agrégation de paiements WinnerLife (FastAPI).

Le service est appelé par le backend Node (routes internes/proxy) avec le jeton
`PAYMENTS_SERVICE_TOKEN`. Les webhooks des opérateurs arrivent directement ici
et sont authentifiés par signature HMAC. En mode sandbox, une page de paiement
simulée permet de tester tout le parcours sans argent réel.
"""

from __future__ import annotations

import asyncio
import hmac
import html
import logging
import os
from contextlib import asynccontextmanager
from typing import Any
from urllib.parse import parse_qs

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse

from . import __version__
from .backend import BackendClient
from .config import PaymentConfig
from .service import PaymentService, PaymentServiceError
from .storage import PaymentStorage

logger = logging.getLogger("winnerlife.payments")

SANDBOX_STATUS_LABELS = {
    "succeeded": "Paiement simulé validé",
    "failed": "Paiement simulé refusé",
    "expired": "Demande expirée",
    "manual_review": "Vérification manuelle requise",
}


def _page(title: str, body: str, *, status_code: int = 200) -> HTMLResponse:
    document = f"""<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<style>
  :root {{ color-scheme: light; }}
  body {{ margin: 0; min-height: 100vh; display: flex; align-items: center;
         justify-content: center; background: #fff7ed; color: #1f2937;
         font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }}
  main {{ width: min(440px, 92vw); background: #ffffff; border-radius: 18px;
          padding: 28px; box-shadow: 0 18px 45px rgba(124, 45, 18, .18);
          border-top: 6px solid #f97316; }}
  h1 {{ margin: 0 0 8px; font-size: 21px; }}
  .hint {{ color: #6b7280; font-size: 13px; margin: 0 0 18px; }}
  dl {{ display: grid; grid-template-columns: auto 1fr; gap: 8px 14px;
        margin: 0 0 20px; font-size: 14px; }}
  dt {{ color: #6b7280; }}
  dd {{ margin: 0; font-weight: 600; word-break: break-word; }}
  .amount {{ font-size: 26px; font-weight: 800; color: #c2410c; }}
  button {{ width: 100%; padding: 13px 16px; border: 0; border-radius: 12px;
            font-size: 15px; font-weight: 700; cursor: pointer; }}
  .ok {{ background: #16a34a; color: white; margin-bottom: 10px; }}
  .ko {{ background: #fee2e2; color: #991b1b; }}
  .note {{ margin-top: 18px; padding: 12px; border-radius: 12px;
           background: #eff6ff; color: #1e3a8a; font-size: 12px; }}
  .badge {{ display: inline-block; padding: 4px 10px; border-radius: 999px;
            background: #ffedd5; color: #9a3412; font-size: 12px;
            font-weight: 700; margin-bottom: 14px; }}
</style>
</head>
<body><main>{body}</main></body></html>"""
    return HTMLResponse(content=document, status_code=status_code)


def create_app(
    config: PaymentConfig | None = None,
    *,
    storage: PaymentStorage | None = None,
    provider=None,
    backend: BackendClient | None = None,
    service: PaymentService | None = None,
    start_loop: bool | None = None,
) -> FastAPI:
    if service is not None:
        config = config or service.config
        storage = storage or service.storage
        provider = provider or service.provider
        backend = backend or service.backend
    config = config or PaymentConfig.from_env()
    storage = storage or PaymentStorage(config.db_path)
    if provider is None:
        from .providers import build_provider

        provider = build_provider(config)
    backend = backend or BackendClient(
        base_url=config.backend_url,
        service_token=config.backend_token,
    )
    service = service or PaymentService(
        storage=storage,
        provider=provider,
        backend=backend,
        config=config,
    )
    if start_loop is None:
        start_loop = not config.disable_scheduler

    def require_service(authorization: str | None = Header(default=None)) -> None:
        if not config.service_token:
            raise PaymentServiceError(
                "Service paiements non configuré : PAYMENTS_SERVICE_TOKEN manquant",
                code="payments_misconfigured",
                status=503,
            )
        expected = f"Bearer {config.service_token}"
        provided = authorization or ""
        if not hmac.compare_digest(provided, expected):
            raise PaymentServiceError(
                "Jeton de service paiements invalide ou absent",
                code="unauthorized",
                status=401,
            )

    async def read_json(request: Request) -> dict[str, Any]:
        try:
            payload = await request.json()
        except Exception as error:
            raise PaymentServiceError(
                "Corps JSON invalide", code="invalid_json", status=400
            ) from error
        if not isinstance(payload, dict):
            raise PaymentServiceError(
                "Corps JSON invalide", code="invalid_json", status=400
            )
        return payload

    async def worker() -> None:
        service.scheduler_running = True
        try:
            while True:
                try:
                    await service.scheduler_tick()
                except asyncio.CancelledError:
                    raise
                except Exception:  # pragma: no cover - boucle de fond
                    logger.exception("Cycle de paiements en erreur")
                await asyncio.sleep(5)
        finally:
            service.scheduler_running = False

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        task: asyncio.Task | None = None
        if start_loop and config.ready and provider.is_configured:
            task = asyncio.create_task(worker())
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
            else:
                service.scheduler_running = False
            storage.close()

    app = FastAPI(
        title="WinnerLife — Agrégateur de paiements",
        version=__version__,
        lifespan=lifespan,
    )
    app.state.config = config
    app.state.storage = storage
    app.state.provider = provider
    app.state.service = service

    @app.exception_handler(PaymentServiceError)
    async def payment_error_handler(_request: Request, exc: PaymentServiceError) -> JSONResponse:
        content: dict[str, Any] = {
            "success": False,
            "code": exc.code,
            "error": exc.message,
        }
        for key, value in exc.extra.items():
            content.setdefault(key, value)
        return JSONResponse(status_code=exc.status, content=content)

    # --- Santé et pilotage ------------------------------------------------

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "winnerlife-payments",
            "version": __version__,
            "provider": provider.name,
            "mode": "sandbox" if provider.name == "sandbox" else "live",
        }

    @app.get("/status", dependencies=[Depends(require_service)])
    async def status() -> dict[str, Any]:
        return await service.status()

    @app.post("/deposits", dependencies=[Depends(require_service)])
    async def create_deposit(request: Request) -> dict[str, Any]:
        payload = await read_json(request)
        result = await service.create_deposit(payload)
        return {
            "success": True,
            "duplicated": result["duplicated"],
            "intent": service.serialize_intent(result["intent"]),
        }

    @app.post("/withdrawals", dependencies=[Depends(require_service)])
    async def create_withdrawal(request: Request) -> dict[str, Any]:
        payload = await read_json(request)
        result = await service.create_withdrawal(payload)
        return {
            "success": True,
            "duplicated": result["duplicated"],
            "intent": service.serialize_intent(result["intent"]),
        }

    # --- Intentions de paiement ------------------------------------------

    @app.get("/intents", dependencies=[Depends(require_service)])
    async def list_intents(
        kind: str | None = Query(default=None),
        status: str | None = Query(default=None),
        callbackStatus: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        result = service.list_intents(
            kind=kind or None,
            status=status or None,
            callback_status=callbackStatus or None,
            limit=limit,
            offset=offset,
        )
        return {"success": True, **result}

    @app.get("/intents/{intent_id}", dependencies=[Depends(require_service)])
    async def get_intent(intent_id: str) -> dict[str, Any]:
        return {"success": True, "intent": service.get_intent_detail(intent_id)}

    @app.post("/intents/{intent_id}/reconcile", dependencies=[Depends(require_service)])
    async def reconcile_intent(intent_id: str) -> dict[str, Any]:
        await service.reconcile_intent(intent_id, manual=True)
        return {"success": True, "intent": service.get_intent_detail(intent_id)}

    @app.post("/intents/{intent_id}/callback", dependencies=[Depends(require_service)])
    async def resend_callback(intent_id: str) -> dict[str, Any]:
        await service.resend_callback(intent_id)
        return {"success": True, "intent": service.get_intent_detail(intent_id)}

    @app.post("/intents/{intent_id}/simulate", dependencies=[Depends(require_service)])
    async def simulate_intent(intent_id: str, request: Request) -> dict[str, Any]:
        payload = await read_json(request)
        outcome = await service.simulate_intent(intent_id, str(payload.get("outcome") or ""))
        intent = outcome["intent"]
        return {
            "success": True,
            "result": outcome.get("result"),
            "intent": service.get_intent_detail(str(intent["id"])),
        }

    # --- Rapprochement ----------------------------------------------------

    @app.post("/reconcile", dependencies=[Depends(require_service)])
    async def reconcile_all() -> dict[str, Any]:
        run = await service.run_reconciliation(trigger="manual")
        return {"success": True, "run": service.serialize_run(run)}

    @app.get("/reconciliation", dependencies=[Depends(require_service)])
    async def reconciliation_runs(
        limit: int = Query(default=20, ge=1, le=100),
    ) -> dict[str, Any]:
        return {"success": True, "runs": service.list_reconciliation_runs(limit=limit)}

    # --- Webhooks opérateurs ---------------------------------------------

    @app.post("/webhooks/{provider_name}")
    async def webhook(provider_name: str, request: Request) -> dict[str, Any]:
        raw_body = await request.body()
        headers = {key: value for key, value in request.headers.items()}
        return await service.handle_webhook(provider_name, raw_body, headers)

    # --- Pages publiques (retour et sandbox) -----------------------------

    @app.get("/payment/return", response_class=HTMLResponse)
    async def payment_return() -> HTMLResponse:
        return _page(
            "Paiement en cours de vérification",
            "<h1>Merci</h1><p class='hint'>Votre paiement est en cours de "
            "vérification automatique.</p><p>Vous pouvez retourner dans "
            "l'application WinnerLife : votre solde sera mis à jour dès "
            "confirmation de l'opérateur.</p>",
        )

    @app.get("/payment/cancel", response_class=HTMLResponse)
    async def payment_cancel() -> HTMLResponse:
        return _page(
            "Paiement annulé",
            "<h1>Paiement annulé</h1><p class='hint'>Aucun débit ne sera "
            "effectué.</p><p>Vous pouvez retourner dans l'application "
            "WinnerLife pour reprendre.</p>",
        )

    def _sandbox_disabled_page() -> HTMLResponse:
        return _page(
            "Page indisponible",
            "<h1>Page indisponible</h1><p class='hint'>Le mode sandbox "
            "n'est pas actif sur ce service.</p>",
            status_code=404,
        )

    def _sandbox_receipt(intent: dict[str, Any]) -> HTMLResponse:
        status = str(intent.get("status") or "")
        label = SANDBOX_STATUS_LABELS.get(status, f"Statut : {status}")
        product = "Dépôt" if intent.get("kind") == "deposit" else "Retrait"
        amount = int(intent.get("amount_gnf") or 0)
        ok = status == "succeeded"
        message = (
            "Le portefeuille WinnerLife a été mis à jour."
            if ok and intent.get("kind") == "deposit"
            else (
                "Le retrait a été confirmé côté backend."
                if ok
                else (
                    "La transaction a été annulée / remboursée."
                    if status in ("failed", "expired") and intent.get("kind") == "withdrawal"
                    else "Aucun crédit n'a été ajouté au portefeuille."
                )
            )
        )
        body = f"""
        <span class="badge">Mode sandbox — aucun argent réel</span>
        <h1>{html.escape(label)}</h1>
        <p class="hint">{html.escape(product)} · référence {html.escape(str(intent.get('reference') or ''))}</p>
        <p class="amount">{amount:,} GNF</p>
        <p>{html.escape(message)}</p>
        <p class="note">Vous pouvez retourner dans l'application WinnerLife
        et actualiser votre portefeuille.</p>
        """.replace(",", " ")
        return _page(label, body)

    def _sandbox_checkout_page(intent: dict[str, Any], token: str) -> HTMLResponse:
        status = str(intent.get("status") or "")
        if status not in ("initiated", "pending", "processing"):
            return _sandbox_receipt(intent)
        reference = str(intent.get("reference") or "")
        amount = int(intent.get("amount_gnf") or 0)
        phone = str(intent.get("phone_number") or "")
        safe_token = html.escape(token, quote=True)
        safe_ref = html.escape(reference, quote=True)
        body = f"""
        <span class="badge">Mode sandbox — aucun argent réel</span>
        <h1>Paiement de démonstration</h1>
        <p class="hint">Simulez la validation ou le refus de ce paiement
        Orange Money.</p>
        <p class="amount">{amount:,} GNF</p>
        <dl>
          <dt>Référence</dt><dd>{html.escape(reference)}</dd>
          <dt>Numéro</dt><dd>{html.escape(phone)}</dd>
          <dt>Type</dt><dd>{'Dépôt' if intent.get('kind') == 'deposit' else 'Retrait'}</dd>
        </dl>
        <form method="post" action="/sandbox/checkout/{safe_ref}">
          <input type="hidden" name="token" value="{safe_token}">
          <button class="ok" name="outcome" value="success" type="submit">
            Valider le paiement (simulation)
          </button>
          <button class="ko" name="outcome" value="failed" type="submit">
            Refuser le paiement (simulation)
          </button>
        </form>
        <p class="note">Cette page n'existe qu'en mode sandbox. En production,
        le joueur valide son paiement uniquement dans l'interface Orange Money.</p>
        """.replace(",", " ")
        return _page("Paiement sandbox", body)

    @app.get("/sandbox/checkout/{reference}", response_class=HTMLResponse)
    async def sandbox_checkout_get(reference: str, request: Request) -> HTMLResponse:
        if provider.name != "sandbox":
            return _sandbox_disabled_page()
        token = str(request.query_params.get("token") or "")
        if not service.verify_sandbox_checkout(reference, token):
            return _page(
                "Lien invalide",
                "<h1>Lien de paiement invalide</h1><p class='hint'>Le jeton "
                "de cette page sandbox est incorrect.</p>",
                status_code=403,
            )
        intent = storage.get_intent_by_reference(reference)
        if intent is None:
            return _page(
                "Paiement introuvable",
                "<h1>Paiement introuvable</h1><p class='hint'>Cette référence "
                "n'existe pas.</p>",
                status_code=404,
            )
        return _sandbox_checkout_page(intent, token)

    @app.post("/sandbox/checkout/{reference}", response_class=HTMLResponse)
    async def sandbox_checkout_post(reference: str, request: Request) -> HTMLResponse:
        if provider.name != "sandbox":
            return _sandbox_disabled_page()
        raw = (await request.body()).decode("utf-8", "replace")
        fields = parse_qs(raw)
        token = (fields.get("token") or [""])[0]
        outcome = (fields.get("outcome") or [""])[0]
        if not service.verify_sandbox_checkout(reference, token):
            return _page(
                "Lien invalide",
                "<h1>Lien de paiement invalide</h1><p class='hint'>Le jeton "
                "de cette page sandbox est incorrect.</p>",
                status_code=403,
            )
        try:
            result = await service.simulate_reference(reference, outcome)
        except PaymentServiceError as error:
            return _page(
                "Simulation impossible",
                f"<h1>Simulation impossible</h1><p class='hint'>{html.escape(error.message)}</p>",
                status_code=error.status,
            )
        intent = result["intent"]
        return _sandbox_receipt(intent)

    return app


app = create_app()
