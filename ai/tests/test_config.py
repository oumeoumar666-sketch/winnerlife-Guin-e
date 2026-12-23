from __future__ import annotations

import unittest

from app.config import ALLOWED_LEAGUES, AiConfig, ConfigError


class ConfigTests(unittest.TestCase):
    def test_defaults_are_autonomous_with_guardrails(self):
        config = AiConfig()
        self.assertTrue(config.enabled)
        self.assertFalse(config.paused)
        self.assertFalse(config.dry_run)
        self.assertTrue(config.auto_create)
        self.assertTrue(config.auto_live)
        self.assertTrue(config.auto_settle)
        self.assertTrue(config.auto_cancel)
        self.assertTrue(config.require_odds)
        self.assertEqual(set(config.leagues), set(ALLOWED_LEAGUES))
        self.assertEqual(len(ALLOWED_LEAGUES), 10)
        self.assertIn("nba", ALLOWED_LEAGUES)
        self.assertIn("nfl", ALLOWED_LEAGUES)
        self.assertGreater(config.min_odds, 1.0)
        self.assertLess(config.min_odds, config.max_odds)

    def test_apply_updates_fields_and_rejects_bad_values(self):
        config = AiConfig()
        config.apply({"dry_run": True, "scan_interval_seconds": 300, "leagues": ["eng.1", "fra.1"]})
        self.assertTrue(config.dry_run)
        self.assertEqual(config.scan_interval_seconds, 300)
        self.assertEqual(config.leagues, ["eng.1", "fra.1"])

        for patch in (
            {"inconnu": 1},
            {"scan_interval_seconds": 5},
            {"leagues": ["ligue.1"]},
            {"leagues": []},
            {"min_odds": 5.0, "max_odds": 3.0},
            {"enabled": "peut-etre"},
            {"odds_margin_percent": 50},
            {"max_matches_per_cycle": 20, "max_managed_matches": 10},
        ):
            with self.assertRaises(ConfigError, msg=str(patch)):
                AiConfig().apply(patch)

    def test_round_trip_ignores_version_and_unknown_metadata(self):
        config = AiConfig()
        config.apply({"odds_margin_percent": 4.5, "leagues": ["ita.1"]})
        payload = config.to_dict()
        self.assertIn("version", payload)
        restored = AiConfig.from_dict(payload)
        self.assertEqual(restored.odds_margin_percent, 4.5)
        self.assertEqual(restored.leagues, ["ita.1"])
        public = restored.to_public()
        self.assertEqual(len(public["availableLeagues"]), 10)
        self.assertEqual(public["leagueLabels"], {"ita.1": "Serie A"})


if __name__ == "__main__":
    unittest.main()
