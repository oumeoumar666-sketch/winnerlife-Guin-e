"""Tests du connecteur Orange Money (API officielle simulée via MockTransport)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import unittest
from urllib.parse import parse_qs

import httpx
from fastapi.testclient import TestClient

from app.backend import BackendError
from app.config import PaymentConfig
from app.main import create_app
from app.providers.base import (
    CollectionRequest,
    PayoutRequest,
    ProviderError,
    ProviderNotConfigured,
    normalize_phone_number,
    normalize_status,
    parse_amount,
)
from app.providers.orange_money import OrangeMoneyProvider
from app.service import PaymentService
from app.storage import PaymentStorage
from tests.helpers import Clock, FakeBackend, make_config

AUTH = {"Authorization": "Bearer secret-test"}
WEBHOOK_SECRET = "orange-webhook-secret"


def orange_config(**overrides) -> PaymentConfig:
    values = {
        "provider": "orange_money",
        "orange_client_id": "client-id-test",
        "orange_client_secret": "client-secret-test",
        "orange_merchant_key": "merchant-key-test",
        "orange_webhook_secret": WEBHOOK_SECRET,
    }
    values.update(overrides)
    return make_config(**values)


class OrangeTestServer:
    """Transport httpx scriptable qui imite l'API Orange Money."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.token_response = (
            200,
            {"access_token": "tok-1", "token_type": "Bearer", "expires_in": 3600},
        )
        self.collection_response = (
            200,
            {
                "status": "INITIATED",
                "pay_token": "pay-token-1",
                "txnid": "or-txn-1",
                "payment_url": "https://orange.test/webpayment/pay/abc",
                "message": "Paiement créé",
            },
        )
        self.status_response = (
            200,
            {
                "status": "SUCCESS",
                "txnid": "or-txn-1",
                "amount": 50_000,
                "currency": "GNF",
            },
        )
        self.payout_response = (
            200,
            {"status": "SUCCESS", "transaction_id": "or-payout-1"},
        )
        self.balance_response = (
            200,
            {"available_balance": 2_000_000, "currency": "GNF"},
        )
        self.routes: dict[str, tuple[int, dict]] = {}

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        url = str(request.url).split("?")[0]
        if url in self.routes:
            status, body = self.routes[url]
            return httpx.Response(status, json=body)
        if url == "https://api.orange.com/oauth/v3/token":
            return httpx.Response(*self.token_response[:1], json=self.token_response[1])
        if url.endswith("/webpayment"):
            return httpx.Response(
                self.collection_response[0], json=self.collection_response[1]
            )
        if url.endswith("/transactionstatus"):
            return httpx.Response(self.status_response[0], json=self.status_response[1])
        if url.endswith("/payout"):
            return httpx.Response(self.payout_response[0], json=self.payout_response[1])
        if url.endswith("/balance"):
            return httpx.Response(self.balance_response[0], json=self.balance_response[1])
        return httpx.Response(404, json={"message": "not found"})

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handler)

    def find(self, suffix: str) -> httpx.Request:
        matches = [r for r in self.requests if str(r.url).split("?")[0].endswith(suffix)]
        if not matches:
            raise AssertionError(f"aucune requête vers {suffix}")
        return matches[-1]


def hmac_signature(secret: str, body: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()


class OrangeHelpersTests(unittest.TestCase):
    def test_normalize_status_maps_operator_statuses(self):
        self.assertEqual(normalize_status("SUCCESS"), "succeeded")
        self.assertEqual(normalize_status("completed"), "succeeded")
        self.assertEqual(normalize_status("INITIATED"), "pending")
        self.assertEqual(normalize_status("PENDING"), "pending")
        self.assertEqual(normalize_status("PROCESSING"), "processing")
        self.assertEqual(normalize_status("FAILED"), "failed")
        self.assertEqual(normalize_status("UNSUCCESSFUL"), "failed")
        self.assertEqual(normalize_status("EXPIRED"), "expired")
        self.assertEqual(normalize_status("CANCELLED"), "failed")
        self.assertEqual(normalize_status("quelque_chose"), "unknown")
        self.assertEqual(normalize_status(None), "unknown")

    def test_amount_and_phone_helpers(self):
        self.assertEqual(parse_amount(50000), 50000)
        self.assertEqual(parse_amount("50 000"), 50000)
        self.assertIsNone(parse_amount(0))
        self.assertIsNone(parse_amount(-5))
        self.assertIsNone(parse_amount(True))
        self.assertIsNone(parse_amount("12.5"))
        self.assertEqual(normalize_phone_number("620123456"), "+224620123456")
        self.assertEqual(normalize_phone_number("+224 620 12 34 56"), "+224620123456")
        self.assertEqual(normalize_phone_number("00224620123456"), "+224620123456")
        self.assertEqual(normalize_phone_number("224620123456"), "+224620123456")
        with self.assertRaises(ValueError):
            normalize_phone_number("123")

    def test_webhook_signature_verification_variants(self):
        config = orange_config()
        provider = OrangeMoneyProvider(config)
        body = b'{"order_id":"WL-DEP-1","status":"SUCCESS"}'
        good = hmac_signature(WEBHOOK_SECRET, body)
        self.assertTrue(
            provider.verify_webhook(body, {"X-Orange-Signature": good})
        )
        self.assertTrue(
            provider.verify_webhook(
                body, {"x-orange-signature": f"sha256={good}"}
            )
        )
        self.assertTrue(
            provider.verify_webhook(
                body, {"X-Orange-Signature": f"hmac-sha256={good.upper()}"}
            )
        )
        self.assertFalse(
            provider.verify_webhook(body, {"X-Orange-Signature": "faux"})
        )
        self.assertFalse(
            provider.verify_webhook(body + b" ", {"X-Orange-Signature": good})
        )
        self.assertFalse(provider.verify_webhook(body, {}))
        unconfigured = OrangeMoneyProvider(orange_config(orange_webhook_secret=""))
        self.assertFalse(
            unconfigured.verify_webhook(body, {"X-Orange-Signature": good})
        )

    def test_webhook_parsing_and_missing_reference(self):
        config = orange_config()
        provider = OrangeMoneyProvider(config)
        event = provider.parse_webhook(
            {
                "order_id": "WL-DEP-1",
                "status": "SUCCESS",
                "amount": 50000,
                "currency": "GNF",
                "txnid": "or-1",
            }
        )
        self.assertEqual(event.reference, "WL-DEP-1")
        self.assertEqual(event.status, "succeeded")
        self.assertEqual(event.amount_gnf, 50000)
        self.assertEqual(event.currency, "GNF")
        self.assertEqual(event.provider_ref, "or-1")
        with self.assertRaises(ProviderError):
            provider.parse_webhook({"status": "SUCCESS"})

    def test_config_public_summary_hides_secrets(self):
        config = orange_config(orange_payout_url="https://orange.test/payout")
        summary = config.public_summary()
        self.assertEqual(summary["provider"], "orange_money")
        self.assertEqual(summary["mode"], "live")
        self.assertTrue(summary["providerConfigured"])
        self.assertTrue(summary["payoutConfigured"])
        self.assertTrue(config.ready)
        text = json.dumps(summary)
        for secret in (
            "client-id-test",
            "client-secret-test",
            "merchant-key-test",
            WEBHOOK_SECRET,
        ):
            self.assertNotIn(secret, text)


class OrangeProviderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = OrangeTestServer()
        self.config = orange_config(
            orange_payout_url="https://api.orange.com/payout",
            orange_balance_url="https://api.orange.com/balance",
        )
        self.provider = OrangeMoneyProvider(self.config, transport=self.server.transport())

    def test_oauth_token_and_collection_request(self):
        import asyncio

        request = CollectionRequest(
            reference="WL-DEP-ABC",
            amount_gnf=50_000,
            currency="GNF",
            phone_number="+224620123456",
            user_id="user_1",
            transaction_id="tx_1",
        )
        result = asyncio.run(self.provider.request_collection(request))
        self.assertEqual(result.status, "pending")
        self.assertEqual(result.provider_ref, "or-txn-1")
        self.assertEqual(result.provider_token, "pay-token-1")
        self.assertEqual(result.payment_url, "https://orange.test/webpayment/pay/abc")
        self.assertTrue(result.instructions)

        token_request = self.server.find("/oauth/v3/token")
        self.assertEqual(token_request.method, "POST")
        expected_basic = base64.b64encode(
            b"client-id-test:client-secret-test"
        ).decode("ascii")
        self.assertEqual(
            token_request.headers["authorization"], f"Basic {expected_basic}"
        )
        self.assertEqual(
            parse_qs(token_request.content.decode())["grant_type"],
            ["client_credentials"],
        )

        collection = self.server.find("/webpayment")
        self.assertEqual(collection.method, "POST")
        self.assertEqual(collection.headers["authorization"], "Bearer tok-1")
        body = json.loads(collection.content)
        self.assertEqual(body["merchant_key"], "merchant-key-test")
        self.assertEqual(body["order_id"], "WL-DEP-ABC")
        self.assertEqual(body["amount"], 50_000)
        self.assertEqual(body["currency"], "GNF")
        self.assertEqual(body["notif_url"], "https://payments.test/webhooks/orange")
        self.assertEqual(body["return_url"], "https://payments.test/payment/return")

    def test_status_lookup_and_float(self):
        import asyncio

        intent = {
            "reference": "WL-DEP-ABC",
            "amount_gnf": 50_000,
            "provider_token": "pay-token-1",
        }
        status = asyncio.run(self.provider.get_status(intent))
        self.assertEqual(status.status, "succeeded")
        self.assertEqual(status.amount_gnf, 50_000)
        self.assertEqual(status.currency, "GNF")
        self.assertEqual(status.provider_ref, "or-txn-1")
        request = self.server.find("/transactionstatus")
        body = json.loads(request.content)
        self.assertEqual(body["order_id"], "WL-DEP-ABC")
        self.assertEqual(body["pay_token"], "pay-token-1")
        snapshot = asyncio.run(self.provider.get_float())
        self.assertIsNotNone(snapshot)
        self.assertEqual(snapshot.available_gnf, 2_000_000)
        self.assertEqual(snapshot.source, "orange_money")

    def test_missing_configuration_raises_provider_not_configured(self):
        import asyncio

        provider = OrangeMoneyProvider(make_config(provider="orange_money"))
        with self.assertRaises(ProviderNotConfigured):
            asyncio.run(provider.request_collection(CollectionRequest(
                reference="WL-DEP-1",
                amount_gnf=1000,
                currency="GNF",
                phone_number="+224620123456",
                user_id="user_1",
                transaction_id="tx_1",
            )))

    def test_collection_incomplete_response_is_rejected(self):
        import asyncio

        self.server.collection_response = (200, {"status": "INITIATED"})
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(self.provider.request_collection(CollectionRequest(
                reference="WL-DEP-2",
                amount_gnf=1000,
                currency="GNF",
                phone_number="+224620123456",
                user_id="user_1",
                transaction_id="tx_2",
            )))
        self.assertEqual(caught.exception.code, "provider_invalid_response")

    def test_collection_5xx_is_retryable(self):
        import asyncio

        self.server.routes["https://api.orange.com/orange-money-webpay/gn/v1/webpayment"] = (
            503,
            {"message": "service indisponible"},
        )
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(self.provider.request_collection(CollectionRequest(
                reference="WL-DEP-3",
                amount_gnf=1000,
                currency="GNF",
                phone_number="+224620123456",
                user_id="user_1",
                transaction_id="tx_3",
            )))
        self.assertEqual(caught.exception.code, "provider_unavailable")
        self.assertTrue(caught.exception.retryable)

    def test_payout_success_and_uncertain_5xx(self):
        import asyncio

        request = PayoutRequest(
            reference="WL-WDR-1",
            amount_gnf=20_000,
            currency="GNF",
            phone_number="+224620123456",
            user_id="user_1",
            transaction_id="tx_9",
        )
        result = asyncio.run(self.provider.request_payout(request))
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.provider_ref, "or-payout-1")
        payout_request = self.server.find("/payout")
        body = json.loads(payout_request.content)
        self.assertEqual(body["phone_number"], "+224620123456")
        self.assertEqual(body["order_id"], "WL-WDR-1")

        self.server.routes["https://api.orange.com/payout"] = (
            500,
            {"message": "panne"},
        )
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(self.provider.request_payout(request))
        self.assertEqual(caught.exception.code, "provider_unavailable")
        self.assertTrue(caught.exception.uncertain)


class OrangeServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.server = OrangeTestServer()
        self.config = orange_config(
            orange_payout_url="https://api.orange.com/payout",
            orange_balance_url="https://api.orange.com/balance",
        )
        self.storage = PaymentStorage(":memory:")
        self.backend = FakeBackend()
        self.provider = OrangeMoneyProvider(
            self.config, transport=self.server.transport()
        )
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

    def tearDown(self) -> None:
        self.storage.close()

    def deposit(self, tx_id="tx_or_dep", amount=50_000):
        self.backend.add_transaction(tx_id, kind="deposit", amount_gnf=amount)
        return self.client.post(
            "/deposits",
            headers=AUTH,
            json={
                "transactionId": tx_id,
                "userId": "user_1",
                "amountGNF": amount,
                "phoneNumber": "620123456",
                "operator": "Orange Money",
            },
        )

    def test_orange_deposit_live_flow_webhook_and_status_exposed_safely(self):
        response = self.deposit()
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["provider"], "orange_money")
        self.assertEqual(intent["status"], "pending")
        self.assertEqual(intent["paymentUrl"], "https://orange.test/webpayment/pay/abc")
        self.assertEqual(intent["providerRef"], "or-txn-1")
        self.assertEqual(intent["failureCode"], None)
        self.assertNotIn("pay-token-1", json.dumps(intent))
        self.assertNotIn("client-secret-test", response.text)
        # Le jeton opérateur reste stocké uniquement côté serveur pour la
        # consultation de statut.
        self.assertEqual(
            self.storage.get_intent(intent["id"])["provider_token"], "pay-token-1"
        )

        # Webhook Orange signé HMAC.
        payload = {
            "order_id": intent["reference"],
            "status": "SUCCESS",
            "amount": 50_000,
            "currency": "GNF",
            "txnid": "or-txn-1",
        }
        body = json.dumps(payload).encode("utf-8")
        signature = "sha256=" + hmac_signature(WEBHOOK_SECRET, body)
        response = self.client.post(
            "/webhooks/orange_money",
            content=body,
            headers={
                "x-orange-signature": signature,
                "content-type": "application/json",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["result"], "succeeded")
        self.assertEqual(self.backend.transactions["tx_or_dep"]["status"], "completed")
        self.assertEqual(len(self.backend.confirm_calls), 1)
        detail = self.client.get(f"/intents/{intent['id']}", headers=AUTH).json()["intent"]
        self.assertEqual(detail["status"], "succeeded")
        self.assertEqual(detail["callbackStatus"], "delivered")

        # Webhook non signé refusé.
        self.assertEqual(
            self.client.post(
                "/webhooks/orange_money",
                content=body,
                headers={"content-type": "application/json"},
            ).status_code,
            401,
        )

        # Le statut sandbox n'est plus accessible.
        self.assertEqual(
            self.client.post(
                f"/intents/{intent['id']}/simulate",
                headers=AUTH,
                json={"outcome": "success"},
            ).status_code,
            409,
        )
        self.assertEqual(
            self.client.get(
                f"/sandbox/checkout/{intent['reference']}?token=x"
            ).status_code,
            404,
        )

        # Statut public : mode live, aucun secret.
        status = self.client.get("/status", headers=AUTH).json()
        self.assertEqual(status["provider"], "orange_money")
        self.assertEqual(status["mode"], "live")
        self.assertTrue(status["providerConfigured"])
        self.assertTrue(status["payoutConfigured"])
        self.assertEqual(status["float"]["availableGNF"], 2_000_000)
        self.assertNotIn("client-secret-test", json.dumps(status))

    def test_orange_reconcile_uses_status_endpoint(self):
        response = self.deposit(tx_id="tx_or_reconcile")
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        response = self.client.post(f"/intents/{intent['id']}/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        detail = response.json()["intent"]
        self.assertEqual(detail["status"], "succeeded")
        self.assertEqual(detail["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_or_reconcile"]["status"], "completed")
        status_request = self.server.find("/transactionstatus")
        body = json.loads(status_request.content)
        self.assertEqual(body["order_id"], intent["reference"])
        self.assertEqual(body["pay_token"], "pay-token-1")

    def test_orange_deposit_provider_error_marks_failed_without_credit(self):
        self.server.routes["https://api.orange.com/orange-money-webpay/gn/v1/webpayment"] = (
            400,
            {"message": "montant invalide"},
        )
        response = self.deposit(tx_id="tx_or_bad")
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["status"], "failed")
        self.assertEqual(intent["failureCode"], "provider_rejected")
        self.assertEqual(intent["callbackStatus"], "none")
        self.assertEqual(self.backend.transactions["tx_or_bad"]["status"], "pending")
        self.assertEqual(self.backend.confirm_calls, [])

    def test_orange_payout_success_pending_and_failure(self):
        # Succès immédiat.
        self.backend.add_transaction("tx_or_w1", kind="withdrawal", amount_gnf=20_000)
        ok = self.client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_or_w1",
                "userId": "user_1",
                "amountGNF": 20_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(ok.status_code, 200, ok.text)
        intent = ok.json()["intent"]
        self.assertEqual(intent["provider"], "orange_money")
        self.assertEqual(intent["status"], "succeeded")
        self.assertEqual(intent["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_or_w1"]["status"], "completed")

        # En attente puis échec → annulation/remboursement backend.
        self.server.payout_response = (200, {"status": "INITIATED", "transaction_id": "p-2"})
        self.backend.add_transaction("tx_or_w2", kind="withdrawal", amount_gnf=15_000)
        pending = self.client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_or_w2",
                "userId": "user_1",
                "amountGNF": 15_000,
                "phoneNumber": "620123456",
            },
        ).json()["intent"]
        self.assertEqual(pending["status"], "processing")
        self.server.status_response = (
            200,
            {"status": "FAILED", "txnid": "p-2", "amount": 15_000, "currency": "GNF"},
        )
        failed = self.client.post(
            f"/intents/{pending['id']}/reconcile", headers=AUTH
        ).json()["intent"]
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["callbackStatus"], "delivered")
        self.assertEqual(self.backend.transactions["tx_or_w2"]["status"], "cancelled")
        self.assertEqual(len(self.backend.cancel_calls), 1)

    def test_orange_payout_5xx_goes_to_manual_review_without_refund(self):
        self.server.routes["https://api.orange.com/payout"] = (
            502,
            {"message": "bad gateway"},
        )
        self.backend.add_transaction("tx_or_w3", kind="withdrawal", amount_gnf=18_000)
        response = self.client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_or_w3",
                "userId": "user_1",
                "amountGNF": 18_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        self.assertEqual(intent["status"], "manual_review")
        self.assertEqual(intent["failureCode"], "provider_unavailable")
        self.assertEqual(intent["callbackStatus"], "none")
        self.assertEqual(self.backend.transactions["tx_or_w3"]["status"], "pending")
        self.assertEqual(self.backend.cancel_calls, [])

    def test_orange_status_unknown_goes_to_manual_review(self):
        self.server.status_response = (200, {"status": "MYSTERE"})
        response = self.deposit(tx_id="tx_or_unknown")
        self.assertEqual(response.status_code, 200, response.text)
        intent = response.json()["intent"]
        response = self.client.post(f"/intents/{intent['id']}/reconcile", headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        detail = response.json()["intent"]
        self.assertEqual(detail["status"], "manual_review")
        self.assertEqual(detail["failureCode"], "unknown_status")
        self.assertEqual(self.backend.confirm_calls, [])


class OrangeMisconfiguredServiceTests(unittest.TestCase):
    def make_client(self, config: PaymentConfig, backend: FakeBackend | None = None):
        storage = PaymentStorage(":memory:")
        backend = backend or FakeBackend()
        from app.providers import build_provider

        provider = build_provider(config)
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
        return TestClient(app, raise_server_exceptions=False), storage, backend

    def test_missing_orange_credentials_returns_503_without_network(self):
        config = make_config(provider="orange_money")
        client, storage, backend = self.make_client(config)
        status = client.get("/status", headers=AUTH).json()
        self.assertFalse(status["ready"])
        self.assertFalse(status["providerConfigured"])
        self.assertIn("ORANGE_CLIENT_ID", status["providerMissing"])
        self.assertTrue(status["configErrors"])
        backend.add_transaction("tx_1", amount_gnf=10_000)
        response = client.post(
            "/deposits",
            headers=AUTH,
            json={
                "transactionId": "tx_1",
                "userId": "user_1",
                "amountGNF": 10_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["code"], "provider_not_configured")
        self.assertIn("ORANGE_CLIENT_ID", " ".join(response.json()["missing"]))
        storage.close()

    def test_missing_payout_endpoint_keeps_withdrawals_manual(self):
        config = orange_config()
        client, storage, backend = self.make_client(config)
        backend.add_transaction("tx_w", kind="withdrawal", amount_gnf=10_000)
        response = client.post(
            "/withdrawals",
            headers=AUTH,
            json={
                "transactionId": "tx_w",
                "userId": "user_1",
                "amountGNF": 10_000,
                "phoneNumber": "620123456",
            },
        )
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["code"], "payout_not_configured")
        status = client.get("/status", headers=AUTH).json()
        self.assertFalse(status["payoutConfigured"])
        storage.close()

    def test_bad_provider_value_is_reported(self):
        config = make_config(provider="inconnu")
        errors = config.validation_errors()
        self.assertTrue(any("PAYMENTS_PROVIDER" in message for message in errors))


if __name__ == "__main__":
    unittest.main()
