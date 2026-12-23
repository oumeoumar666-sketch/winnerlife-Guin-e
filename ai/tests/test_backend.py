from __future__ import annotations

import json
import unittest

import httpx

from app.backend import BackendClient, BackendError


class BackendClientTests(unittest.IsolatedAsyncioTestCase):
    def _client(self, handler, **kwargs):
        return BackendClient(
            base_url="http://backend.test",
            admin_token="jeton-admin",
            transport=httpx.MockTransport(handler),
            **kwargs,
        )

    async def test_import_match_posts_payload_with_actor_header(self):
        seen = {}

        def handler(request):
            seen["method"] = request.method
            seen["path"] = request.url.path
            seen["actor"] = request.headers.get("x-admin-actor")
            seen["admin"] = request.headers.get("x-admin-token")
            seen["body"] = json.loads(request.content)
            return httpx.Response(200, json={"success": True, "match": {}})

        payload = {
            "source": "espn",
            "externalId": "401878737",
            "homeTeam": "Aston Villa",
            "awayTeam": "Leeds United",
            "startsAt": "2026-12-26T12:30:00Z",
            "markets": {"matchResult": True, "doubleChance": True, "totals": True},
        }
        client = self._client(handler)
        result = await client.import_match(payload)

        self.assertTrue(result["success"])
        self.assertEqual(seen["method"], "POST")
        self.assertEqual(seen["path"], "/api/admin/football/matches/import")
        self.assertEqual(seen["actor"], "IA%20WinnerLife")
        self.assertEqual(seen["admin"], "jeton-admin")
        self.assertEqual(seen["body"], payload)

    async def test_set_live_posts_camel_case_score(self):
        seen = {}

        def handler(request):
            seen["path"] = request.url.path
            seen["body"] = json.loads(request.content)
            return httpx.Response(200, json={"success": True, "match": {}})

        client = self._client(handler)
        await client.set_live(
            "match-1",
            home_goals=2,
            away_goals=1,
            minute=67,
            period="67'",
        )

        self.assertEqual(seen["path"], "/api/admin/football/matches/match-1/live")
        self.assertEqual(
            seen["body"],
            {"homeGoals": 2, "awayGoals": 1, "minute": 67, "period": "67'"},
        )

    async def test_settle_and_cancel_post_expected_bodies(self):
        calls = []

        def handler(request):
            calls.append(
                (
                    request.url.path,
                    json.loads(request.content),
                )
            )
            return httpx.Response(200, json={"success": True})

        client = self._client(handler)
        await client.settle_match("match-2", home_goals=1, away_goals=0)
        await client.cancel_match("match-3", reason="Match reporté")

        self.assertEqual(
            calls,
            [
                (
                    "/api/admin/football/matches/match-2/settle",
                    {"homeGoals": 1, "awayGoals": 0},
                ),
                (
                    "/api/admin/football/matches/match-3/cancel",
                    {"reason": "Match reporté"},
                ),
            ],
        )

    async def test_backend_error_exposes_code_and_status(self):
        def handler(request):
            return httpx.Response(
                409,
                json={"success": False, "code": "invalid_state", "error": "Déjà réglé"},
            )

        client = self._client(handler)
        with self.assertRaises(BackendError) as raised:
            await client.close_match("match-4")
        self.assertEqual(raised.exception.code, "invalid_state")
        self.assertEqual(raised.exception.status, 409)
        self.assertEqual(raised.exception.message, "Déjà réglé")


if __name__ == "__main__":
    unittest.main()
