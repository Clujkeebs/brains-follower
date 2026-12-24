"""Local tests for the optional Runpod worker. No key, GPU, model or network needed.

Run from the repo root:  python -m unittest discover -s runpod -p 'test_*.py' -v
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import client  # noqa: E402
import handler  # noqa: E402

GOOD_SIGNAL = {
    "text": "#BTC long cmp Sl 43687 Tp 48379",
    "parsed": {
        "pair": "BTC",
        "direction": "long",
        "entryType": "market",
        "entry": None,
        "entryLow": None,
        "entryHigh": None,
        "stopLoss": 43687,
        "takeProfits": [48379],
        "leverage": 10,
    },
    "market_price": 45000,
    "images": [
        "https://cdn4.telegram-cdn.org/file/chart.jpg",
        "https://cdn4.telegram-cdn.org/file/chart.jpg",
        "https://cdn1.telegram-cdn.org/file/second.jpg",
        "https://cdn1.telegram-cdn.org/file/third.jpg",
        "https://example.com/evil.jpg",
        "http://cdn4.telegram-cdn.org/file/plain-http.jpg",
    ],
}


def take_reply(**overrides):
    data = {"verdict": "take", "confidence": 78, "summary": "Clean long.", "reasons": ["levels ok"], "image_read": "4h chart"}
    data.update(overrides)
    return json.dumps(data)


class ChecksTest(unittest.TestCase):
    def test_valid_long_market_signal(self):
        checks = handler.compute_checks(handler.normalize_parsed(GOOD_SIGNAL["parsed"]), 45000)
        self.assertEqual(checks["entryUsed"], 45000)
        self.assertEqual(checks["entrySource"], "market price")
        self.assertEqual(checks["stopLossSide"], "valid")
        self.assertEqual(checks["targetsSide"], "valid")
        self.assertEqual(checks["rewardRisk"], 2.57)
        self.assertEqual(checks["notes"], [])

    def test_stop_on_wrong_side_is_invalid(self):
        parsed = handler.normalize_parsed({**GOOD_SIGNAL["parsed"], "stopLoss": 46000})
        checks = handler.compute_checks(parsed, 45000)
        self.assertEqual(checks["stopLossSide"], "invalid")
        self.assertIsNone(checks["rewardRisk"])

    def test_short_target_above_entry_is_invalid(self):
        parsed = handler.normalize_parsed({**GOOD_SIGNAL["parsed"], "direction": "short", "takeProfits": [40000, 46000]})
        checks = handler.compute_checks(parsed, 45000)
        self.assertEqual(checks["targetsSide"], "invalid")
        self.assertIsNone(checks["rewardRisk"])

    def test_range_entry_fills_at_edge_nearest_market(self):
        base = {**GOOD_SIGNAL["parsed"], "entryType": "range", "entryLow": 0.0000120, "entryHigh": 0.0000130, "stopLoss": 0.0000110, "takeProfits": [0.0000160]}
        long_checks = handler.compute_checks(handler.normalize_parsed(base), None)
        self.assertAlmostEqual(long_checks["entryUsed"], 0.0000130)
        self.assertEqual(long_checks["entrySource"], "planned entry")
        short_checks = handler.compute_checks(handler.normalize_parsed({**base, "direction": "short", "stopLoss": 0.0000140, "takeProfits": [0.0000100]}), None)
        self.assertAlmostEqual(short_checks["entryUsed"], 0.0000120)
        self.assertEqual(short_checks["stopLossSide"], "valid")

    def test_limit_entry_uses_listed_price(self):
        parsed = handler.normalize_parsed({**GOOD_SIGNAL["parsed"], "entryType": "limit", "entry": 44000})
        checks = handler.compute_checks(parsed, 45000)
        self.assertEqual(checks["entryUsed"], 44000)
        self.assertEqual(checks["entrySource"], "planned entry")

    def test_missing_direction_is_noted(self):
        parsed = handler.normalize_parsed({**GOOD_SIGNAL["parsed"], "direction": None})
        checks = handler.compute_checks(parsed, 45000)
        self.assertEqual(checks["stopLossSide"], "unknown")
        self.assertTrue(any("Direction is missing" in n for n in checks["notes"]))


class InputTest(unittest.TestCase):
    def test_normalize_parsed_rejects_bad_numbers(self):
        parsed = handler.normalize_parsed(
            {"pair": 5, "direction": "up", "entryType": "soon", "entry": True, "stopLoss": "abc", "takeProfits": [1, None, "2", float("nan"), True], "leverage": "10"}
        )
        self.assertIsNone(parsed["pair"])
        self.assertIsNone(parsed["direction"])
        self.assertIsNone(parsed["entryType"])
        self.assertIsNone(parsed["entry"])
        self.assertIsNone(parsed["stopLoss"])
        self.assertEqual(parsed["takeProfits"], [1.0, 2.0])
        self.assertEqual(parsed["leverage"], 10.0)

    def test_non_dict_parsed_is_empty(self):
        parsed = handler.normalize_parsed(["nope"])
        self.assertIsNone(parsed["direction"])
        self.assertEqual(parsed["takeProfits"], [])

    def test_image_url_allowlist(self):
        self.assertTrue(handler.is_allowed_image_url("https://cdn4.telegram-cdn.org/file/a.jpg"))
        self.assertTrue(handler.is_allowed_image_url("https://telesco.pe/file/a.jpg"))
        self.assertFalse(handler.is_allowed_image_url("http://cdn4.telegram-cdn.org/file/a.jpg"))
        self.assertFalse(handler.is_allowed_image_url("https://example.com/a.jpg"))
        self.assertFalse(handler.is_allowed_image_url("https://telegram-cdn.org.evil.com/a.jpg"))
        self.assertFalse(handler.is_allowed_image_url(123))
        self.assertFalse(handler.is_allowed_image_url("not a url"))


class ReviewTest(unittest.TestCase):
    def test_take_reply_is_parsed(self):
        result = handler.review(GOOD_SIGNAL, lambda prompt, images: take_reply(), "test-model")
        self.assertEqual(result["verdict"], "take")
        self.assertEqual(result["confidence"], 0.78)
        self.assertEqual(result["provider"], "runpod")
        self.assertEqual(result["model"], "test-model")
        self.assertEqual(result["image_read"], "4h chart")
        self.assertIsNone(result["error"])
        # deduped, capped at MAX_IMAGES, Telegram CDN only
        self.assertEqual(result["images_read"], 2)

    def test_prompt_gets_only_allowed_images_and_checks(self):
        seen = {}

        def ask(prompt, images):
            seen["prompt"] = prompt
            seen["images"] = images
            return take_reply()

        handler.review(GOOD_SIGNAL, ask, "test-model")
        self.assertEqual(
            seen["images"],
            ["https://cdn4.telegram-cdn.org/file/chart.jpg", "https://cdn1.telegram-cdn.org/file/second.jpg"],
        )
        self.assertIn("rewardRisk: 2.57", seen["prompt"])
        self.assertIn("Attached Telegram images: 2.", seen["prompt"])

    def test_fenced_reply_and_confidence_bounds(self):
        fenced = "```json\n" + take_reply(verdict="skip", confidence=140, reasons=["a", "b", "c", "d", "e"], summary="", image_read="") + "\n```"
        result = handler.parse_review(fenced, "test-model", 0)
        self.assertEqual(result["verdict"], "skip")
        self.assertEqual(result["confidence"], 1.0)
        self.assertEqual(len(result["reasons"]), 4)
        self.assertEqual(result["summary"], "AI rejected this signal.")
        self.assertIsNone(result["image_read"])

    def test_fractional_confidence_is_not_divided_twice(self):
        result = handler.parse_review(take_reply(confidence=0.65), "test-model", 0)
        self.assertEqual(result["confidence"], 0.65)

    def test_garbage_reply_fails_closed(self):
        for raw in ["not json", "{}", '{"verdict":"maybe"}', "", None]:
            result = handler.parse_review(raw, "test-model", 0)
            self.assertEqual(result["verdict"], "unavailable", raw)
            self.assertIsNotNone(result["error"], raw)

    def test_missing_text_and_images_is_rejected(self):
        result = handler.review({}, lambda prompt, images: take_reply(), "test-model")
        self.assertEqual(result["verdict"], "unavailable")
        self.assertIn("no post text", result["error"])

    def test_non_dict_payload_is_rejected(self):
        result = handler.review("nope", lambda prompt, images: take_reply(), "test-model")
        self.assertEqual(result["verdict"], "unavailable")

    def test_no_model_runtime_fails_closed(self):
        result = handler.review(GOOD_SIGNAL, None, "test-model")
        self.assertEqual(result["verdict"], "unavailable")
        self.assertIn("No vision model runtime", result["error"])

    def test_model_error_fails_closed(self):
        def boom(prompt, images):
            raise RuntimeError("out of memory")

        result = handler.review(GOOD_SIGNAL, boom, "test-model")
        self.assertEqual(result["verdict"], "unavailable")
        self.assertIn("out of memory", result["error"])
        self.assertEqual(result["checks"]["stopLossSide"], "valid")

    def test_generated_text_formats(self):
        chat = [{"generated_text": [{"role": "user", "content": "q"}, {"role": "assistant", "content": "hello"}]}]
        self.assertEqual(handler.generated_text(chat), "hello")
        blocks = [{"generated_text": [{"role": "assistant", "content": [{"type": "text", "text": "hello"}]}]}]
        self.assertEqual(handler.generated_text(blocks), "hello")
        plain = [{"generated_text": "plain reply"}]
        self.assertEqual(handler.generated_text(plain), "plain reply")
        self.assertEqual(handler.generated_text([]), "")


class WorkerSetupTest(unittest.TestCase):
    def test_worker_config_hands_handler_to_runpod(self):
        self.assertEqual(handler.worker_config(), {"handler": handler.handler})
        self.assertTrue(callable(handler.worker_config()["handler"]))

    def test_model_id_comes_from_optional_env(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("RUNPOD_VISION_MODEL", None)
            self.assertEqual(handler.vision_model(), handler.DEFAULT_MODEL)
        with mock.patch.dict(os.environ, {"RUNPOD_VISION_MODEL": "  org/model  "}):
            self.assertEqual(handler.vision_model(), "org/model")

    def test_handler_fails_closed_without_gpu_runtime(self):
        result = handler.handler({"input": GOOD_SIGNAL})
        self.assertEqual(result["verdict"], "unavailable")
        self.assertIsNotNone(result["error"])

    def test_handler_rejects_malformed_job(self):
        self.assertEqual(handler.handler({})["verdict"], "unavailable")
        self.assertEqual(handler.handler("not a dict")["verdict"], "unavailable")

    def test_selftest_passes(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(handler.selftest(), 0)
        self.assertIn("selftest OK", out.getvalue())


class ClientTest(unittest.TestCase):
    def test_key_and_endpoint_are_optional_env(self):
        self.assertEqual(client.load_config({}), {"api_key": "", "endpoint_id": ""})
        self.assertEqual(client.load_config({"RUNPOD_API_KEY": "  ", "RUNPOD_ENDPOINT_ID": "ep"}), {"api_key": "", "endpoint_id": "ep"})
        self.assertEqual(client.load_config({"RUNPOD_API_KEY": "k", "RUNPOD_ENDPOINT_ID": "ep"}), {"api_key": "k", "endpoint_id": "ep"})

    def test_build_endpoint_needs_key_and_endpoint(self):
        with self.assertRaises(client.ConfigError) as ctx:
            client.build_endpoint({"api_key": "", "endpoint_id": ""})
        self.assertIn("RUNPOD_API_KEY", str(ctx.exception))
        self.assertIn("RUNPOD_ENDPOINT_ID", str(ctx.exception))

    def test_dry_run_works_without_key_and_never_prints_it(self):
        with mock.patch.dict(os.environ, {}, clear=True), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(client.main(["--dry-run"]), 0)
        self.assertIn("RUNPOD_API_KEY: unset (optional)", out.getvalue())
        secret = "rpa_do_not_print_me"
        with mock.patch.dict(os.environ, {"RUNPOD_API_KEY": secret, "RUNPOD_ENDPOINT_ID": "ep123"}, clear=True), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(client.main(["--dry-run"]), 0)
        self.assertNotIn(secret, out.getvalue())
        self.assertIn("RUNPOD_API_KEY: set", out.getvalue())

    def test_submit_without_key_exits_with_message(self):
        with mock.patch.dict(os.environ, {}, clear=True), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(client.main([]), 2)
        self.assertIn("RUNPOD_API_KEY is not set", err.getvalue())

    def test_submit_sends_payload_through_endpoint(self):
        sent = {}

        class FakeEndpoint:
            def run_sync(self, payload):
                sent["payload"] = payload
                return {"verdict": "take", "confidence": 0.8}

        with mock.patch.object(client, "build_endpoint", return_value=FakeEndpoint()), mock.patch.object(client, "load_payload", return_value=GOOD_SIGNAL), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(client.main([]), 0)
        self.assertEqual(sent["payload"], GOOD_SIGNAL)
        self.assertIn('"verdict": "take"', out.getvalue())


if __name__ == "__main__":
    unittest.main()
