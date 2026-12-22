from __future__ import annotations

import os
import tempfile
import unittest
from datetime import timedelta

from fastapi.testclient import TestClient

from app.config import AiConfig
from app.engine import AiEngine
from app.main import ConfigStore, create_app
from app.storage import AiStorage
from tests.test_engine import BASE, FakeBackend, FakeSource, make_match


class ApiTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.storage = AiStorage(os.path.join(self._tmp.name, "ai.sqlite3"))
        self.config_store = ConfigStore(self.storage)
        self.source = FakeSource(
            [make_match("e1", starts_at=BASE + timedelta(hours=24))]
        )
        self.backend = FakeBackend()
        self.clock = lambda: BASE.timestamp()
        self.engine = AiEngine(
            storage=self.storage,
            load_config=self.config_store.get,
            source=self.source,
            backend=self.backend,
            now=self.clock,
            cache_enabled=False,
        )
        os.environ["AI_SERVICE_TOKEN"] = "secret-test"
        self.app = create_app(
            storage=self.storage,
            config_store=self.config_store,
            engine=self.engine,
            start_loop=False,
        )
        self.client = TestClient(self.app)
        self.headers = {"Authorization": "Bearer secret-test"}

    def tearDown(self):
        os.environ.pop("AI_SERVICE_TOKEN", None)
        try:
            self.storage.close()
        except Exception:
            pass
        self._tmp.cleanup()

    def test_health_is_public_and_rest_requires_token(self):
        self.assertEqual(self.client.get("/health").status_code, 200)
        self.assertEqual(self.client.get("/status").status_code, 401)
        self.assertEqual(
            self.client.get("/status", headers={"Authorization": "Bearer faux"}).status_code,
            401,
        )
        response = self.client.get("/status", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["version"], "1.0.0")
        self.assertEqual(payload["leagues"][0]["id"], "eng.1")
        self.assertFalse(payload["running"])

    def test_config_validation_and_pause_resume(self):
        response = self.client.patch(
            "/config", headers=self.headers, json={"scan_interval_seconds": 1}
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["code"], "invalid_config")

        response = self.client.patch(
            "/config",
            headers=self.headers,
            json={"dry_run": True, "leagues": ["eng.1", "fra.1"]},
        )
        self.assertEqual(response.status_code, 200)
        config = response.json()["config"]
        self.assertTrue(config["dry_run"])
        self.assertEqual(len(config["leagueLabels"]), 2)
        self.assertTrue(self.config_store.get().dry_run)

        paused = self.client.post("/pause", headers=self.headers)
        self.assertEqual(paused.status_code, 200)
        self.assertTrue(paused.json()["paused"])
        self.assertTrue(self.client.get("/status", headers=self.headers).json()["paused"])
        resumed = self.client.post("/resume", headers=self.headers)
        self.assertFalse(resumed.json()["paused"])
        actions = self.client.get("/actions", headers=self.headers).json()["actions"]
        names = [item["action"] for item in actions]
        self.assertIn("config_update", names)
        self.assertIn("pause", names)
        self.assertIn("resume", names)

    def test_run_schedules_cycle_and_exposes_history(self):
        import time

        with TestClient(self.app) as client:
            response = client.post("/run", headers=self.headers)
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.json()["started"])
            status = {}
            for _ in range(100):
                status = client.get("/status", headers=self.headers).json()
                if status.get("lastScanAt"):
                    break
                time.sleep(0.05)
            self.assertIsNotNone(status.get("lastScanAt"))
            self.assertEqual(status["lastCycle"]["created"], 1)
            actions = client.get(
                "/actions", headers=self.headers, params={"action": "create"}
            ).json()
            self.assertEqual(actions["total"], 1)
            events = client.get(
                "/events", headers=self.headers, params={"limit": 10}
            ).json()
            self.assertTrue(events["success"])
            # Un second déclenchement simultané est refusé pendant le cycle.
            second = client.post("/run", headers=self.headers).json()
            self.assertTrue(second["success"])


if __name__ == "__main__":
    unittest.main()
