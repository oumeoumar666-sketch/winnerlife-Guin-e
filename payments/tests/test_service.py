"""Tests du service d'agrégation de paiements (mode sandbox + moteur)."""

from __future__ import annotations

import asyncio
import json
import unittest
from urllib.parse import parse_qs, urlencode, urlparse

from fastapi.testclient import TestClient

from app.config import PaymentConfig
from app.main import create_app
from app.providers.base import ProviderError, ProviderStatus
from app.providers.sandbox import SandboxProvider
from app.service import PaymentService
from app.storage import PaymentStorage
from tests.helpers import Clock, FakeBackend, make_config, sign_sandbox, webhook_body

AUTH = {"Authorization": "Bearer secret-test"}


class ScriptedProvider(SandboxProvider):
    """Sandbox dont les réponses de statut sont programmées par le test."""

    def __init__(self, config: PaymentConfig) -> None:
        super().__init__(config)
        self.statuses: list[object] = []
        self.status_calls = 0

    async def get_status(self, intent):
        self.status_calls += 1
        if self.statuses:
            item = self.statuses.pop(0)
            if isinstance(item, Exception):
                raise item
            if callable(item):
                return item(intent)
            return item
        return await super().get_status(intent)


class ScriptedPayoutProvider(SandboxProvider):
    """Sandbox dont la création de retrait lève une erreur programmée."""

    def __init__(self, config: PaymentConfig, error: Exception | None = None) -> None:
        super().__init__(config)
        self.error = error

    async def request_payout(self, req):
        if self.error is not None:
            raise self.error
        return await super().request_payout(req)


class PaymentTestCase(unittest.TestCase):
    config_overrides: dict = {}

    def setUp(self) -> None:
        self.clock = Clock()
        self.config = make_config(**self.config_overrides)
        self.storage = PaymentStorage(":memory:")
        self.backend = FakeBackend()
        self.provider = self.make_provider(self.config)
        self.service = PaymentService(
            storage=self.storage,
            provider=self.provider,
            backend=self.backend,
            config=self.config,
            clock=self.clock,
        )
        self.app = create_app(
            config=self.config,
            storage=self.storage,
            provider=self.provider,
            backend=self.backend,
            service=self.service,
            start_loop=False,
        )
        self.client = TestClient(self.app, raise_server_exceptions=False)

    def make_provider(self, config: PaymentConfig):
        return SandboxProvider(config)

    def tearDown(self) -> None:
        try:
            self.storage.close()
        except Exception:
            pass

    # --- Aides -------------------------------------------------------------

    def create_deposit(
        self,
        *,
        tx_id: str = "tx_deposit_1",
        amount: int = 50_000,
        phone: str = "620123456",
        operator: str = "Orange Money",
        **extra,
    ):
        tx = self.backend.transactions.get(tx_id)
        if tx is None:
            self.backend.add_transaction(tx_id, kind="deposit", amount_gnf=amount)
        payload = {
            "transactionId": tx_id,
            "userId": "user_1",
            "amountGNF": amount,
            "phoneNumber": phone,
            "operator": operator,
        }
        payload.update(extra)
        return self.client.post("/deposits", headers=AUTH, json=payload)

    def create_withdrawal(
        self,
        *,
        tx_id: str = "tx_withdraw_1",
        amount: int = 20_000,
        phone: str = "620123456",
        **extra,
    ):
        tx = self.backend.transactions.get(tx_id)
        if tx is None:
            self.backend.add_transaction(tx_id, kind="withdrawal", amount_gnf=amount)
        payload = {
            "transactionId": tx_id,
            "userId": "user_1",
            "amountGNF": amount,
            "phoneNumber": phone,
            "operator": "Orange Money",
        }
        payload.update(extra)
        return self.client.post("/withdrawals", headers=AUTH, json=payload)

    def create_deposit_intent(self, **kwargs) -> dict:
        response = self.create_deposit(**kwargs)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["intent"]

    def create_withdrawal_intent(self, **kwargs) -> dict:
        response = self.create_withdrawal(**kwargs)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["intent"]

    def get_intent(self, intent_id: str) -> dict:
        response = self.client.get(f"/intents/{intent_id}", headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["intent"]

    def sandbox_checkout(self, payment_url: str):
        parsed = urlparse(payment_url)
        path = parsed.path
        token = parse_qs(parsed.query).get("token", [""])[0]
        reference = path.rsplit("/", 1)[-1]
        return reference, token, f"{path}?token={token}"

    def post_sandbox_form(self, reference: str, token: str, outcome: str):
        body = urlencode({"token": token, "outcome": outcome})
        return self.client.post(
            f"/sandbox/checkout/{reference}",
            content=body,
            headers={"content-type": "application/x-www-form-urlencoded"},
        )


class HealthAndAuthTests(PaymentTestCase):
    def test_health_public_and_internal_routes_require_service_token(self):
        health = self.client.get("/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["provider"], "sandbox")
        self.assertEqual(health.json()["mode"], "sandbox")

        self.assertEqual(self.client.get("/status").status_code, 401)
        self.assertEqual(
            self.client.get(
                "/status", headers={"Authorization": "Bearer mauvais"}
            ).status_code,
            401,
        )
        response = self.client.get("/status", headers=AUTH)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["ready"])
        self.assertEqual(payload["provider"], "sandbox")
        self.assertEqual(payload["mode"], "sandbox")
        self.assertTrue(payload["schedulerRunning"] is False)
        self.assertNotIn("secret-test", json.dumps(payload))
        self.assertNotIn("sandbox-secret", json.dumps(payload))

        self.assertEqual(
            self.client.post("/deposits", json={}).status_code, 401
        )
        self.assertEqual(
            self.client.get("/intents", headers=AUTH).status_code, 200
        )

    def test_missing_service_token_returns_503(self):
        config = make_config(service_token="")
        storage = PaymentStorage(":memory:")
        app = create_app(
            config=config,
            storage=storage,
            provider=SandboxProvider(config),
            backend=FakeBackend(),
            start_loop=False,
        )
        client = TestClient(app)
        response = client.get("/status")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["code"], "payments_misconfigured")
        health = client.get("/health")
        self.assertEqual(health.status_code, 200)
        storage.close()

    def test_config_validation_lists_missing_orange_variables(self):
        config = make_config(provider="orange_money", public_url="https://payments.test")
        errors = config.validation_errors()
        joined = " ".join(errors)
        for name in (
            "ORANGE_CLIENT_ID",
            "ORANGE_CLIENT_SECRET",
            "ORANGE_MERCHANT_KEY",
            "ORANGE_WEBHOOK_SECRET",
        ):
            self.assertIn(name, joined)
        self.assertFalse(config.ready)
        self.assertIn("ORANGE_CLIENT_ID", config.orange_missing_config())
        self.assertNotIn("secret-test", joined)

    def test_invalid_payloads_are_rejected(self):
        bad_amount = self.create_deposit(amount=0)
        self.assertEqual(bad_amount.status_code, 400)
        self.assertEqual(bad_amount.json()["code"], "invalid_amount")
        self.backend.add_transaction("tx_bad_phone", amount_gnf=50_000)
        bad_phone = self.client.post(
            "/deposits",
            headers=AUTH,
            json={
                "transactionId": "tx_bad_phone",
                "userId": "user_1",
                "amountGNF": 50_000,
                "phoneNumber": "12",
            },
        )
        self.assertEqual(bad_phone.status_code, 400)
        self.assertEqual(bad_phone.json()["code"], "invalid_phone")
        self.backend.add_transaction("tx_bad_currency", amount_gnf=50_000)
        bad_currency = self.client.post(
            "/deposits",
            headers=AUTH,
            json={
                "transactionId": "tx_bad_currency",
                "userId": "user_1",
                "amountGNF": 50_000,
                "phoneNumber": "+224 620 12 34 56",
                "currency": "USD",
            },
        )
        self.assertEqual(bad_currency.status_code, 400)
        self.assertEqual(bad_currency.json()["code"], "invalid_currency")
        invalid_json = self.client.post(
            "/deposits",
            headers={**AUTH, "content-type": "application/json"},
            content=b"{pas du json",
        )
        self.assertEqual(invalid_json.status_code, 400)
        self.assertEqual(invalid_json.json()["code"], "invalid_json")
        missing = self.client.get("/intents/pi_inconnu", headers=AUTH)
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json()["code"], "intent_not_found")


class SandboxDepositTests(PaymentTestCase):
    def test_deposit_checkout_success_credits_once_and_is_idempotent(self):
        response = self.create_deposit()
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertFalse(payload["duplicated"])
        intent = payload["intent"]
        self.assertEqual(intent["status"], "pending")
        self.assertTrue(intent["reference"].startswith("WL-DEP-"))
        self.assertTrue(intent["paymentUrl"].startswith("https://payments.test/sandbox/checkout/"))
        self.assertEqual(intent["amountGNF"], 50_000)
        self.assertEqual(intent["phoneNumber"], "+224620123456")
        self.assertTrue(intent["instructions"])
        self.assertNotIn("providerToken", intent)

        # Rejeu de la création : même intention, aucun doublon.
        duplicate = self.create_deposit()
        self.assertEqual(duplicate.status_code, 200)
        self.assertTrue(duplicate.json()["duplicated"])
        self.assertEqual(duplicate.json()["intent"]["id"], intent["id"])
        listing = self.client.get("/intents", headers=AUTH).json()
        self.assertEqual(listing["total"], 1)
        conflict = self.create_deposit(amount=60_000)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json()["code"], "intent_conflict")

        # Page de paiement sandbox protégée par jeton signé.
        reference, token, checkout_path = self.sandbox_checkout(intent["paymentUrl"])
        self.assertEqual(reference, intent["reference"])
        page = self.client.get(checkout_path)
        self.assertEqual(page.status_code, 200)
        self.assertIn("Paiement de démonstration", page.text)
        self.assertIn("aucun argent réel", page.text)
        self.assertEqual(
            self.client.get(f"/sandbox/checkout/{reference}?token=faux").status_code,
            403,
        )

        # Validation simulée : le backend est crédité une seule fois.
        receipt = self.post_sandbox_form(reference, token, "success")
        self.assertEqual(receipt.status_code, 200)
        self.assertIn("Paiement simulé validé", receipt.text)

        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "succeeded")
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(detail["callbackAttempts"], 1)
        self.assertEqual(self.backend.transactions["tx_deposit_1"]["status"], "completed")
        self.assertEqual(len(self.backend.confirm_calls), 1)
        self.assertEqual(self.backend.confirm_calls[0]["amountGNF"], 50_000)
        self.assertEqual(self.backend.confirm_calls[0]["kind"], "deposit")
        event_names = {event["event"] for event in detail["events"]}
        self.assertIn("created", event_names)
        self.assertIn("provider_created", event_names)
        self.assertIn("provider_succeeded", event_names)
        self.assertIn("backend_confirmed", event_names)

        # Revalider la page ne crédite pas une seconde fois.
        second = self.post_sandbox_form(reference, token, "success")
        self.assertEqual(second.status_code, 200)
        self.assertEqual(len(self.backend.confirm_calls), 1)
        self.assertEqual(self.get_intent(intent["id"])["status"], "succeeded")
        refreshed_page = self.client.get(checkout_path)
        self.assertIn("Paiement simulé validé", refreshed_page.text)

        # L'endpoint admin de simulation est idempotent aussi.
        again = self.client.post(
            f"/intents/{intent['id']}/simulate",
            headers=AUTH,
            json={"outcome": "success"},
        )
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.json()["result"], "ignored_already_succeeded")
        self.assertEqual(len(self.backend.confirm_calls), 1)

    def test_sandbox_checkout_refusal_marks_failed_without_credit(self):
        intent = self.create_deposit_intent(tx_id="tx_refuse")
        reference, token, _ = self.sandbox_checkout(intent["paymentUrl"])
        receipt = self.post_sandbox_form(reference, token, "failed")
        self.assertEqual(receipt.status_code, 200)
        self.assertIn("Paiement simulé refusé", receipt.text)
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "failed")
        self.assertEqual(detail["failureCode"], "provider_failed")
        self.assertEqual(detail["callbackStatus"], "none")
        self.assertEqual(self.backend.transactions["tx_refuse"]["status"], "pending")
        self.assertEqual(self.backend.confirm_calls, [])

    def test_signed_webhook_validation_dedup_and_signature(self):
        intent = self.create_deposit_intent(tx_id="tx_webhook")
        reference = intent["reference"]

        body = webhook_body(reference, "SUCCESS", amount=50_000)
        invalid = self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={"x-sandbox-signature": "sha256=deadbeef"},
        )
        self.assertEqual(invalid.status_code, 401)
        self.assertEqual(invalid.json()["code"], "invalid_signature")
        self.assertEqual(self.get_intent(intent["id"])["status"], "pending")

        headers = {
            "x-sandbox-signature": sign_sandbox(body),
            "content-type": "application/json",
        }
        response = self.client.post("/webhooks/sandbox", content=body, headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["result"], "succeeded")
        self.assertFalse(response.json()["duplicate"])
        self.assertEqual(self.backend.transactions["tx_webhook"]["status"], "completed")
        self.assertEqual(len(self.backend.confirm_calls), 1)

        # Rejeu exact : duplicate, aucun second crédit.
        replay = self.client.post("/webhooks/sandbox", content=body, headers=headers)
        self.assertEqual(replay.status_code, 200)
        self.assertTrue(replay.json()["duplicate"])
        self.assertEqual(len(self.backend.confirm_calls), 1)

        # Même statut avec un autre identifiant d'événement : ignoré.
        late = webhook_body(reference, "SUCCESS", amount=50_000, event_id="autre")
        late_result = self.client.post(
            "/webhooks/sandbox",
            content=late,
            headers={
                "x-sandbox-signature": sign_sandbox(late),
                "content-type": "application/json",
            },
        )
        self.assertEqual(late_result.status_code, 200)
        self.assertEqual(late_result.json()["result"], "ignored_already_succeeded")
        self.assertEqual(len(self.backend.confirm_calls), 1)

        # Référence inconnue : 200 pour ne pas faire boucler l'opérateur.
        unknown = webhook_body("WL-DEP-INCONNUE", "SUCCESS")
        unknown_result = self.client.post(
            "/webhooks/sandbox",
            content=unknown,
            headers={
                "x-sandbox-signature": sign_sandbox(unknown),
                "content-type": "application/json",
            },
        )
        self.assertEqual(unknown_result.status_code, 200)
        self.assertEqual(unknown_result.json()["result"], "unknown_intent")

        # Mauvais fournisseur / mauvais secret.
        self.assertEqual(
            self.client.post(
                "/webhooks/orange_money",
                content=b"{}",
                headers={"x-sandbox-signature": sign_sandbox(b"{}")},
            ).status_code,
            404,
        )

        status = self.client.get("/status", headers=AUTH).json()
        self.assertGreaterEqual(status["counts"]["webhooks"]["invalid"], 1)

    def test_amount_mismatch_goes_to_manual_review_then_recovers(self):
        intent = self.create_deposit_intent(tx_id="tx_mismatch")
        reference = intent["reference"]
        body = webhook_body(reference, "SUCCESS", amount=40_000, event_id="mismatch-1")
        response = self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["result"], "manual_review_amount_mismatch")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "manual_review")
        self.assertEqual(detail["failureCode"], "amount_mismatch")
        self.assertEqual(self.backend.transactions["tx_mismatch"]["status"], "pending")
        self.assertEqual(self.backend.confirm_calls, [])

        good = webhook_body(reference, "SUCCESS", amount=50_000, event_id="mismatch-2")
        recovered = self.client.post(
            "/webhooks/sandbox",
            content=good,
            headers={
                "x-sandbox-signature": sign_sandbox(good),
                "content-type": "application/json",
            },
        )
        self.assertEqual(recovered.status_code, 200)
        self.assertEqual(recovered.json()["result"], "recovered")
        self.assertEqual(self.get_intent(intent["id"])["status"], "succeeded")
        self.assertEqual(self.backend.transactions["tx_mismatch"]["status"], "completed")
        self.assertEqual(len(self.backend.confirm_calls), 1)

    def test_wrong_currency_and_unknown_status_go_to_manual_review(self):
        intent = self.create_deposit_intent(tx_id="tx_devise")
        body = webhook_body(
            intent["reference"], "SUCCESS", amount=50_000, currency="USD", event_id="dev-1"
        )
        response = self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        self.assertEqual(response.json()["result"], "manual_review_amount_mismatch")
        self.assertEqual(self.get_intent(intent["id"])["status"], "manual_review")

        other = self.create_deposit_intent(tx_id="tx_statut")
        weird = webhook_body(other["reference"], "STATUT_BIZARRE", amount=50_000)
        result = self.client.post(
            "/webhooks/sandbox",
            content=weird,
            headers={
                "x-sandbox-signature": sign_sandbox(weird),
                "content-type": "application/json",
            },
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["result"], "manual_review_unknown_status")
        detail = self.get_intent(other["id"])
        self.assertEqual(detail["status"], "manual_review")
        self.assertEqual(detail["failureCode"], "unknown_status")
        self.assertEqual(self.backend.confirm_calls, [])


class SandboxWithdrawalTests(PaymentTestCase):
    def test_withdrawal_pending_then_success(self):
        response = self.create_withdrawal(tx_id="tx_w_success", amount=30_000)
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["kind"], "withdrawal")
        self.assertEqual(intent["status"], "processing")
        self.assertTrue(intent["reference"].startswith("WL-WDR-"))
        self.assertIsNone(intent["paymentUrl"])
        self.assertEqual(intent["callbackStatus"], "none")

        simulated = self.client.post(
            f"/intents/{intent['id']}/simulate",
            headers=AUTH,
            json={"outcome": "success"},
        )
        self.assertEqual(simulated.status_code, 200, simulated.text)
        self.assertEqual(simulated.json()["result"], "succeeded")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "succeeded")
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_w_success"]["status"], "completed")
        self.assertEqual(len(self.backend.confirm_calls), 1)
        self.assertEqual(self.backend.confirm_calls[0]["kind"], "withdrawal")
        self.assertEqual(self.backend.cancel_calls, [])

    def test_withdrawal_failure_cancels_and_refunds_once(self):
        intent = self.create_withdrawal_intent(tx_id="tx_w_fail", amount=25_000)
        simulated = self.client.post(
            f"/intents/{intent['id']}/simulate",
            headers=AUTH,
            json={"outcome": "failed"},
        )
        self.assertEqual(simulated.status_code, 200, simulated.text)
        self.assertEqual(simulated.json()["result"], "withdrawal_failed")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "failed")
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_w_fail"]["status"], "cancelled")
        self.assertEqual(len(self.backend.cancel_calls), 1)
        self.assertEqual(self.backend.cancel_calls[0]["kind"], "withdrawal")
        self.assertTrue(self.backend.cancel_calls[0]["reason"])
        self.assertEqual(self.backend.confirm_calls, [])

        # Un succès tardif après remboursement part en revue manuelle.
        failed = self.client.post(
            f"/intents/{intent['id']}/simulate",
            headers=AUTH,
            json={"outcome": "success"},
        )
        self.assertEqual(failed.status_code, 200)
        self.assertEqual(failed.json()["result"], "manual_review_late_payout")
        after = self.get_intent(intent["id"])
        self.assertEqual(after["status"], "manual_review")
        self.assertEqual(after["failureCode"], "late_payout_success")
        self.assertEqual(self.backend.transactions["tx_w_fail"]["status"], "cancelled")
        self.assertEqual(len(self.backend.confirm_calls), 0)

    def test_sandbox_payout_immediate_success_configuration(self):
        config = make_config(sandbox_payout_outcome="success")
        storage = PaymentStorage(":memory:")
        backend = FakeBackend()
        backend.add_transaction("tx_immediate", kind="withdrawal", amount_gnf=10_000)
        service = PaymentService(
            storage=storage,
            provider=SandboxProvider(config),
            backend=backend,
            config=config,
            clock=Clock(),
        )
        app = create_app(
            config=config,
            storage=storage,
            provider=service.provider,
            backend=backend,
            service=service,
            start_loop=False,
        )
        client = TestClient(app)
        response = client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_immediate",
                "userId": "user_1",
                "amountGNF": 10_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["status"], "succeeded")
        self.assertEqual(intent["callbackStatus"], "delivered")
        self.assertEqual(backend.transactions["tx_immediate"]["status"], "completed")
        self.assertEqual(len(backend.confirm_calls), 1)
        storage.close()

    def test_simulate_rejects_non_sandbox_and_unknown_intent(self):
        missing = self.client.post(
            "/intents/pi_inconnu/simulate", headers=AUTH, json={"outcome": "success"}
        )
        self.assertEqual(missing.status_code, 404)
        intent = self.create_deposit_intent(tx_id="tx_sim")
        bad = self.client.post(
            f"/intents/{intent['id']}/simulate",
            headers=AUTH,
            json={"outcome": "peut-etre"},
        )
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(bad.json()["code"], "invalid_outcome")


class WithdrawalProviderErrorTests(PaymentTestCase):
    config_overrides = {"sandbox_payout_outcome": "pending"}

    def _app_with_error(self, error: Exception):
        config = make_config()
        storage = PaymentStorage(":memory:")
        backend = FakeBackend()
        provider = ScriptedPayoutProvider(config, error)
        service = PaymentService(
            storage=storage,
            provider=provider,
            backend=backend,
            config=config,
            clock=Clock(),
        )
        app = create_app(
            config=config,
            storage=storage,
            provider=provider,
            backend=backend,
            service=service,
            start_loop=False,
        )
        return TestClient(app), storage, backend

    def test_uncertain_payout_error_goes_to_manual_review_without_refund(self):
        client, storage, backend = self._app_with_error(
            ProviderError("timeout", code="provider_timeout", retryable=True, uncertain=True)
        )
        backend.add_transaction("tx_uncertain", kind="withdrawal", amount_gnf=15_000)
        response = client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_uncertain",
                "userId": "user_1",
                "amountGNF": 15_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["status"], "manual_review")
        self.assertEqual(intent["failureCode"], "provider_timeout")
        self.assertEqual(intent["callbackStatus"], "none")
        self.assertEqual(backend.transactions["tx_uncertain"]["status"], "pending")
        self.assertEqual(backend.cancel_calls, [])
        events = client.get(f"/intents/{intent['id']}", headers=AUTH).json()["intent"]["events"]
        self.assertIn("provider_uncertain", {event["event"] for event in events})
        storage.close()

    def test_definitive_payout_refusal_refunds_player(self):
        client, storage, backend = self._app_with_error(
            ProviderError("refusé", code="provider_rejected", retryable=False, uncertain=False)
        )
        backend.add_transaction("tx_refuse_payout", kind="withdrawal", amount_gnf=15_000)
        response = client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_refuse_payout",
                "userId": "user_1",
                "amountGNF": 15_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["status"], "failed")
        self.assertEqual(intent["failureCode"], "provider_rejected")
        self.assertEqual(intent["callbackStatus"], "delivered")
        self.assertEqual(backend.transactions["tx_refuse_payout"]["status"], "cancelled")
        self.assertEqual(len(backend.cancel_calls), 1)
        storage.close()


class CallbackRetryTests(PaymentTestCase):
    config_overrides = {"callback_max_attempts": 3, "callback_retry_base_seconds": 5}

    def test_callback_failure_schedules_backoff_then_recovers(self):
        intent = self.create_deposit_intent(tx_id="tx_retry")
        self.backend.down = True
        body = webhook_body(intent["reference"], "SUCCESS", amount=50_000)
        headers = {
            "x-sandbox-signature": sign_sandbox(body),
            "content-type": "application/json",
        }
        response = self.client.post("/webhooks/sandbox", content=body, headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["intent"]["status"], "succeeded")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["callbackStatus"], "pending")
        self.assertEqual(detail["callbackAttempts"], 1)
        self.assertIn("backend_error", detail["callbackLastError"])

        # Avant l'échéance, rien n'est retenté.
        due_early = asyncio.run(self.service.process_due_callbacks())
        self.assertEqual(due_early, 0)

        self.clock.advance(seconds=6)
        self.backend.down = False
        due = asyncio.run(self.service.process_due_callbacks())
        self.assertEqual(due, 1)
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(detail["callbackAttempts"], 2)
        self.assertIsNone(detail["callbackLastError"])
        self.assertEqual(self.backend.transactions["tx_retry"]["status"], "completed")
        events = {event["event"] for event in detail["events"]}
        self.assertIn("callback_retry", events)
        self.assertIn("backend_confirmed", events)

    def test_callback_gives_up_after_max_attempts_then_manual_resend(self):
        intent = self.create_deposit_intent(tx_id="tx_giveup")
        self.backend.down = True
        body = webhook_body(intent["reference"], "SUCCESS", amount=50_000)
        self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        # Tentatives suivantes : +5 s, puis +10 s (plafond = 3).
        self.clock.advance(seconds=6)
        asyncio.run(self.service.process_due_callbacks())
        self.assertEqual(self.get_intent(intent["id"])["callbackAttempts"], 2)
        self.clock.advance(seconds=11)
        asyncio.run(self.service.process_due_callbacks())
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["callbackAttempts"], 3)
        self.assertEqual(detail["callbackStatus"], "failed")
        self.assertIn("Échec définitif", " ".join(
            event["message"] or "" for event in detail["events"]
        ))
        self.assertEqual(self.backend.transactions["tx_giveup"]["status"], "pending")

        # Renvoi manuel depuis Gestion une fois le backend rétabli.
        self.backend.down = False
        resent = self.client.post(f"/intents/{intent['id']}/callback", headers=AUTH)
        self.assertEqual(resent.status_code, 200, resent.text)
        self.assertEqual(resent.json()["intent"]["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_giveup"]["status"], "completed")

        # Un second renvoi détecte que le backend est déjà dans l'état voulu.
        again = self.client.post(f"/intents/{intent['id']}/callback", headers=AUTH)
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.json()["intent"]["callbackStatus"], "delivered")
        # 3 tentatives automatiques + 2 renvois manuels (le second détecte que
        # le backend est déjà dans l'état attendu sans re-créditer).
        self.assertEqual(len(self.backend.confirm_calls), 5)
        self.assertEqual(self.backend.transactions["tx_giveup"]["status"], "completed")
        events = {event["event"] for event in again.json()["intent"]["events"]}
        self.assertIn("backend_synced", events)

    def test_callback_conflict_with_backend_marks_failed_requires_review(self):
        intent = self.create_deposit_intent(tx_id="tx_conflict")
        body = webhook_body(intent["reference"], "SUCCESS", amount=50_000)
        # Le backend a déjà annulé la transaction (action manuelle).
        self.backend.transactions["tx_conflict"]["status"] = "cancelled"
        response = self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["intent"]["status"], "succeeded")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["callbackStatus"], "failed")
        self.assertIn("backend_cancelled", detail["callbackLastError"])
        events = {event["event"] for event in detail["events"]}
        self.assertIn("callback_conflict", events)

    def test_resend_callback_not_applicable_for_pending_intent(self):
        intent = self.create_deposit_intent(tx_id="tx_pending_cb")
        response = self.client.post(f"/intents/{intent['id']}/callback", headers=AUTH)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "callback_not_applicable")


class ExpirationAndReconciliationTests(PaymentTestCase):
    def make_provider(self, config: PaymentConfig):
        return ScriptedProvider(config)

    def test_expired_deposit_is_never_credited_then_late_success_recovers(self):
        intent = self.create_deposit_intent(tx_id="tx_expire")
        self.clock.advance(minutes=31)
        run = self.client.post("/reconcile", headers=AUTH)
        self.assertEqual(run.status_code, 200, run.text)
        summary = run.json()["run"]
        self.assertGreaterEqual(summary["checked"], 1)
        self.assertEqual(summary["updated"], 1)
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "expired")
        self.assertEqual(detail["failureCode"], "expired")
        self.assertEqual(self.backend.transactions["tx_expire"]["status"], "pending")
        self.assertEqual(self.backend.confirm_calls, [])
        runs = self.client.get("/reconciliation", headers=AUTH).json()["runs"]
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["id"], summary["id"])

        # Paiement confirmé tardivement par l'opérateur : récupéré et crédité.
        body = webhook_body(intent["reference"], "SUCCESS", amount=50_000, event_id="late-1")
        late = self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        self.assertEqual(late.status_code, 200, late.text)
        self.assertEqual(late.json()["result"], "late_success_recovered")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "succeeded")
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_expire"]["status"], "completed")
        self.assertEqual(len(self.backend.confirm_calls), 1)

    def test_late_success_after_backend_cancel_goes_to_manual_review(self):
        intent = self.create_deposit_intent(tx_id="tx_late_conflict")
        self.clock.advance(minutes=31)
        self.client.post("/reconcile", headers=AUTH)
        self.assertEqual(self.get_intent(intent["id"])["status"], "expired")
        self.backend.transactions["tx_late_conflict"]["status"] = "cancelled"
        body = webhook_body(intent["reference"], "SUCCESS", amount=50_000)
        response = self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["result"], "manual_review_late_success_conflict")
        detail = self.get_intent(intent["id"])
        self.assertEqual(detail["status"], "manual_review")
        self.assertEqual(detail["failureCode"], "late_success_conflict")
        self.assertEqual(detail["callbackStatus"], "failed")
        # Le rappel de confirmation a été tenté puis refusé par le backend
        # (transaction déjà annulée) : aucun crédit n'a eu lieu.
        self.assertEqual(len(self.backend.confirm_calls), 1)
        self.assertEqual(self.backend.transactions["tx_late_conflict"]["status"], "cancelled")

    def test_manual_reconcile_success_from_provider_status(self):
        intent = self.create_deposit_intent(tx_id="tx_reconcile")
        self.provider.statuses.append(
            ProviderStatus(
                status="succeeded",
                provider_ref="or-ref-1",
                amount_gnf=50_000,
                currency="GNF",
                raw_status="SUCCESS",
            )
        )
        response = self.client.post(f"/intents/{intent['id']}/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        detail = response.json()["intent"]
        self.assertEqual(detail["status"], "succeeded")
        self.assertEqual(detail["providerRef"], "or-ref-1")
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_reconcile"]["status"], "completed")
        events = {event["event"] for event in detail["events"]}
        self.assertIn("reconcile_status", events)
        self.assertIn("backend_confirmed", events)

    def test_manual_reconcile_provider_amount_mismatch_goes_to_review(self):
        intent = self.create_deposit_intent(tx_id="tx_reconcile_bad")
        self.provider.statuses.append(
            ProviderStatus(
                status="succeeded",
                provider_ref="or-ref-2",
                amount_gnf=45_000,
                currency="GNF",
                raw_status="SUCCESS",
            )
        )
        response = self.client.post(f"/intents/{intent['id']}/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 200)
        detail = response.json()["intent"]
        self.assertEqual(detail["status"], "manual_review")
        self.assertEqual(detail["failureCode"], "amount_mismatch")
        self.assertEqual(self.backend.confirm_calls, [])

    def test_manual_reconcile_provider_error_returns_502(self):
        intent = self.create_deposit_intent(tx_id="tx_reconcile_err")
        self.provider.statuses.append(
            ProviderError("injoignable", code="provider_unreachable", retryable=True)
        )
        response = self.client.post(f"/intents/{intent['id']}/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["code"], "provider_unreachable")
        self.assertEqual(self.get_intent(intent["id"])["status"], "pending")

    def test_withdrawal_unconfirmed_after_delay_goes_to_manual_review(self):
        intent = self.create_withdrawal_intent(tx_id="tx_w_review", amount=12_000)
        self.assertEqual(intent["status"], "processing")
        self.clock.advance(minutes=11)
        response = self.client.post(f"/intents/{intent['id']}/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        detail = response.json()["intent"]
        self.assertEqual(detail["status"], "manual_review")
        self.assertEqual(detail["failureCode"], "payout_unconfirmed")
        self.assertEqual(self.backend.cancel_calls, [])

    def test_reconciliation_run_records_errors_without_crashing(self):
        intent = self.create_deposit_intent(tx_id="tx_run_err")
        self.clock.advance(seconds=30)
        self.provider.statuses.append(
            ProviderError("panne", code="provider_unavailable", retryable=True)
        )
        response = self.client.post("/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        summary = response.json()["run"]
        self.assertGreaterEqual(summary["errors"], 1)
        self.assertEqual(self.get_intent(intent["id"])["status"], "pending")

    def test_filters_on_intent_listing(self):
        dep = self.create_deposit_intent(tx_id="tx_filter_dep")
        self.create_withdrawal(tx_id="tx_filter_w", amount=5_000)
        body = webhook_body(dep["reference"], "SUCCESS", amount=50_000)
        self.client.post(
            "/webhooks/sandbox",
            content=body,
            headers={
                "x-sandbox-signature": sign_sandbox(body),
                "content-type": "application/json",
            },
        )
        listing = self.client.get(
            "/intents?kind=deposit&status=succeeded", headers=AUTH
        ).json()
        self.assertEqual(listing["total"], 1)
        self.assertEqual(listing["intents"][0]["transactionId"], "tx_filter_dep")
        withdrawals = self.client.get(
            "/intents?kind=withdrawal&callbackStatus=none", headers=AUTH
        ).json()
        self.assertEqual(withdrawals["total"], 1)
        self.assertEqual(withdrawals["intents"][0]["transactionId"], "tx_filter_w")
        status = self.client.get("/status", headers=AUTH).json()
        self.assertEqual(status["counts"]["byKind"]["deposit"]["count"], 1)
        self.assertEqual(status["counts"]["byKind"]["withdrawal"]["count"], 1)
        self.assertEqual(status["float"]["availableGNF"], 10_000_000)


if __name__ == "__main__":
    unittest.main()
