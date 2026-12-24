"""Optional Runpod Serverless GPU worker for Brains Follower.

A self-hosted vision reviewer for signal posts. It takes the post text, the
parser output and up to two Telegram image URLs, computes the same
deterministic pre-checks as the dashboard AI reviewer (src/worker/ai.ts), and
asks a vision-language model for a take/skip verdict. The reply has the same
shape as the AiReview record the dashboard stores.

This worker is opt-in and is not called by the Cloudflare Worker. Paper mode
and the free cloud AI reviewer are unchanged.

Local check without a key:   python runpod/handler.py --selftest
Serve jobs (worker image):   python runpod/handler.py
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import urlparse

import runpod

DEFAULT_MODEL = "Qwen/Qwen2.5-VL-3B-Instruct"
MAX_IMAGES = 2
IMAGE_HOSTS = ("telesco.pe", "telegram-cdn.org", "cdn-telegram.org")
PROVIDER = "runpod"

AskModel = Callable[[str, list[str]], str]

_pipe = None
_pipe_model: str | None = None


def vision_model() -> str:
    """Vision model id from the optional RUNPOD_VISION_MODEL environment variable."""
    return (os.environ.get("RUNPOD_VISION_MODEL") or "").strip() or DEFAULT_MODEL


def _num(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _unavailable(error: str, model: str, images_read: int = 0, checks: dict[str, Any] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "verdict": "unavailable",
        "confidence": 0.0,
        "summary": "",
        "reasons": [],
        "image_read": None,
        "provider": PROVIDER,
        "model": model or None,
        "images_read": images_read,
        "at": _utc_now(),
        "error": error,
    }
    if checks is not None:
        out["checks"] = checks
    return out


def is_allowed_image_url(raw: Any) -> bool:
    """Accept only https URLs on Telegram's media CDNs (same list as the dashboard)."""
    if not isinstance(raw, str):
        return False
    try:
        u = urlparse(raw.strip())
    except ValueError:
        return False
    if u.scheme != "https" or not u.hostname:
        return False
    host = u.hostname.lower()
    return any(host == h or host.endswith("." + h) for h in IMAGE_HOSTS)


def normalize_parsed(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raw = {}
    tps_raw = raw.get("takeProfits")
    tps = [n for n in (_num(v) for v in tps_raw) if n is not None][:10] if isinstance(tps_raw, list) else []
    return {
        "pair": raw.get("pair") if isinstance(raw.get("pair"), str) else None,
        "direction": raw.get("direction") if raw.get("direction") in ("long", "short") else None,
        "entryType": raw.get("entryType") if raw.get("entryType") in ("market", "limit", "range") else None,
        "entry": _num(raw.get("entry")),
        "entryLow": _num(raw.get("entryLow")),
        "entryHigh": _num(raw.get("entryHigh")),
        "stopLoss": _num(raw.get("stopLoss")),
        "takeProfits": tps,
        "leverage": _num(raw.get("leverage")),
    }


def planned_entry(parsed: dict[str, Any]) -> float | None:
    """Same rule as src/lib/parser.ts plannedEntry: range fills at the edge nearest the market."""
    if parsed["entryType"] == "range":
        if parsed["entryLow"] is None or parsed["entryHigh"] is None:
            return None
        return parsed["entryLow"] if parsed["direction"] == "short" else parsed["entryHigh"]
    if parsed["entryType"] == "limit":
        return parsed["entry"]
    return None


def compute_checks(parsed: dict[str, Any], market_price: float | None = None) -> dict[str, Any]:
    """Deterministic numeric checks so the model does not redo the arithmetic (mirrors computeQuantChecks)."""
    notes: list[str] = []
    entry_used: float | None = None
    entry_source = "none"
    if parsed["entryType"] in ("limit", "range"):
        plan = planned_entry(parsed)
        if plan is not None and plan > 0:
            entry_used = plan
            entry_source = "planned entry"
    elif market_price is not None and market_price > 0:
        entry_used = market_price
        entry_source = "market price"

    stop_loss_side = "unknown"
    targets_side = "unknown"
    reward_risk: float | None = None
    direction = parsed["direction"]
    stop_loss = parsed["stopLoss"]
    take_profits = parsed["takeProfits"]
    if direction is None:
        notes.append("Direction is missing.")
    elif entry_used is None:
        notes.append("No entry price could be computed (no reference market price for this pair).")
    elif stop_loss is not None:
        sl_ok = stop_loss < entry_used if direction == "long" else stop_loss > entry_used
        stop_loss_side = "valid" if sl_ok else "invalid"
        if take_profits:
            tps_ok = all(tp > entry_used if direction == "long" else tp < entry_used for tp in take_profits)
            targets_side = "valid" if tps_ok else "invalid"
            risk = abs(entry_used - stop_loss)
            if sl_ok and tps_ok and risk > 0:
                reward_risk = round(abs(take_profits[0] - entry_used) / risk, 2)
    return {
        "entryUsed": entry_used,
        "entrySource": entry_source,
        "stopLossSide": stop_loss_side,
        "targetsSide": targets_side,
        "rewardRisk": reward_risk,
        "notes": notes,
    }


def build_prompt(text: str, parsed: dict[str, Any], checks: dict[str, Any], image_count: int, images_attached: int) -> str:
    """The review prompt. Same rules and reply format as the dashboard reviewer."""
    if image_count == 0:
        image_note = ""
    elif images_attached == 0:
        image_note = (
            f"\n\nAttached Telegram images: {image_count}. You cannot see them; you are a text-only reviewer. "
            "Judge from the text only. If the text alone is not enough, answer skip."
        )
    elif images_attached < image_count:
        image_note = (
            f"\n\nAttached Telegram images: {image_count}. Only {images_attached} could be loaded and attached to this message."
        )
    else:
        image_note = (
            f"\n\nAttached Telegram images: {image_count}. They are attached to this message. "
            "Check them for chart context and for any contradiction with the text."
        )
    shown = {k: parsed[k] for k in ("pair", "direction", "entryType", "entry", "entryLow", "entryHigh", "stopLoss", "takeProfits", "leverage")}
    entry_line = (
        f"- entryUsed: {checks['entryUsed']} "
        f"({'current market price, used for the market/CMP entry' if checks['entrySource'] == 'market price' else 'planned entry from the parser'})"
        if checks["entryUsed"] is not None
        else "- entryUsed: null (no entry price could be computed; missing reference price)"
    )
    sl_line = (
        f"- stopLossSide: {checks['stopLossSide']} (stop loss: {parsed['stopLoss'] if parsed['stopLoss'] is not None else 'missing'}; "
        "valid means below the entry for a long, above the entry for a short)"
    )
    tps_text = ", ".join(str(t) for t in parsed["takeProfits"]) if parsed["takeProfits"] else "missing"
    tp_line = (
        f"- targetsSide: {checks['targetsSide']} (take profits: {tps_text}; "
        "valid means every target is above the entry for a long, below the entry for a short)"
    )
    rr_line = (
        f"- rewardRisk: {checks['rewardRisk'] if checks['rewardRisk'] is not None else 'null'} "
        "(distance from entry to first take profit divided by distance from entry to stop loss; null means not computable)"
    )
    lines = [
        "You are the risk gate of an automated crypto-futures copy-trading bot. Decide whether the bot may auto-trade this Telegram signal with real money. You cannot change the order size or the levels; you only answer take or skip.",
        "",
        "How to read the parser output:",
        '- entryType "market" means the entry is the first market price at execution (CMP). A market entry is complete without a numeric entry price; this is the normal format of this channel.',
        '- entryType "limit" or "range" means the entry is the listed entry price or the entry_low-entry_high range.',
        "- takeProfits is the list of target prices. leverage may be null; the bot applies its own leverage cap.",
        "",
        "Pre-checks computed by code from the parser output and the live market price. Treat them as facts and do not redo the arithmetic yourself:",
        entry_line,
        sl_line,
        tp_line,
        rr_line,
    ]
    if checks["notes"]:
        lines.append(f"- notes: {' '.join(checks['notes'])}")
    lines += [
        "",
        'Answer "take" only when ALL of these are true:',
        "- The post is a clear trade signal, not chatter, a results screenshot, an advertisement or a management note.",
        "- Pair and direction are clear, entryType is market, limit or range, stop loss is present and at least one take profit is present.",
        '- stopLossSide is "valid" or "unknown", and targetsSide is "valid" or "unknown". A side marked "invalid" means the stop or a target is on the wrong side of the entry.',
        "- rewardRisk is at least 1.0 or null. A rewardRisk below 1.0 is poor reward for the risk.",
        "- Nothing contradicts, nothing important is missing, and nothing looks like a scam or a guaranteed-profit pitch.",
        "",
        'Otherwise answer "skip". Be strict about contradictions and scams, but do not skip a clean signal just because its entry is written as cmp/market or because an entry is not a number. If you are still unsure, answer "skip".',
        "",
        "Return ONLY one JSON object (no markdown, no prose) with these keys:",
        '{"verdict":"take" or "skip","confidence":integer 0-100,"summary":"one short sentence, max 200 chars","reasons":["short reason"],"image_read":"what the attached image shows, max 160 chars, or empty string"}',
        "",
        "Signal post text:",
        '"""',
        text.strip()[:2000] or "(no text)",
        '"""',
        "",
        "Parser output (does not include image content):",
        json.dumps(shown) + image_note,
    ]
    return "\n".join(lines)


def parse_review(raw: Any, model: str, images_read: int, checks: dict[str, Any] | None = None) -> dict[str, Any]:
    """Parse the model reply. Garbage in means 'unavailable' so live mode fails closed (mirrors parseAiReview)."""
    if not isinstance(raw, str):
        return _unavailable("Vision model reply was not text", model, images_read, checks)
    s = raw.strip()
    s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.IGNORECASE)
    s = re.sub(r"```\s*$", "", s).strip()
    start, end = s.find("{"), s.rfind("}")
    if start < 0 or end <= start:
        return _unavailable("Vision model reply was not JSON", model, images_read, checks)
    try:
        obj = json.loads(s[start : end + 1])
    except ValueError:
        return _unavailable("Vision model reply was not valid JSON", model, images_read, checks)
    if not isinstance(obj, dict):
        return _unavailable("Vision model reply was not valid JSON", model, images_read, checks)
    verdict = str(obj.get("verdict", "")).strip().lower()
    if verdict not in ("take", "skip"):
        return _unavailable("Vision model reply had no take/skip verdict", model, images_read, checks)
    conf = _num(obj.get("confidence"))
    if conf is None:
        conf = 0.0
    if conf > 1:
        conf /= 100
    conf = max(0.0, min(1.0, conf))
    reasons_raw = obj.get("reasons")
    reasons = (
        [r.strip()[:200] for r in reasons_raw if isinstance(r, str) and r.strip()][:4] if isinstance(reasons_raw, list) else []
    )
    image_read_raw = obj.get("image_read")
    image_read = image_read_raw.strip()[:240] if isinstance(image_read_raw, str) and image_read_raw.strip() else None
    summary = str(obj.get("summary", "")).strip()[:300] or ("AI approved this signal." if verdict == "take" else "AI rejected this signal.")
    out: dict[str, Any] = {
        "verdict": verdict,
        "confidence": round(conf, 2),
        "summary": summary,
        "reasons": reasons,
        "image_read": image_read,
        "provider": PROVIDER,
        "model": model,
        "images_read": images_read,
        "at": _utc_now(),
        "error": None,
    }
    if checks is not None:
        out["checks"] = checks
    return out


def _get_pipe(model_id: str) -> Any:
    """Load the vision pipeline once per worker (inside the worker only)."""
    global _pipe, _pipe_model
    if _pipe is None or _pipe_model != model_id:
        from transformers import pipeline  # imported here so local checks run without torch

        _pipe = pipeline("image-text-to-text", model=model_id, device_map="auto")
        _pipe_model = model_id
    return _pipe


def generated_text(output: Any) -> str:
    """Text of the assistant reply from an image-text-to-text pipeline result."""
    if not output:
        return ""
    first = output[0] if isinstance(output, list) else output
    if not isinstance(first, dict):
        return ""
    gen = first.get("generated_text", "")
    if isinstance(gen, list):
        if not gen or not isinstance(gen[-1], dict):
            return ""
        content = gen[-1].get("content", "")
        if isinstance(content, list):
            return " ".join(str(c.get("text", "")) for c in content if isinstance(c, dict))
        return str(content)
    return str(gen)


def ask_model(prompt: str, image_urls: list[str], model_id: str) -> str:
    pipe = _get_pipe(model_id)
    content: list[dict[str, Any]] = [{"type": "image", "url": u} for u in image_urls]
    content.append({"type": "text", "text": prompt})
    output = pipe(text=[{"role": "user", "content": content}], max_new_tokens=300)
    return generated_text(output)


def review(payload: Any, ask: AskModel | None, model: str) -> dict[str, Any]:
    """Validate the job input, compute pre-checks, and ask the model for a verdict."""
    if not isinstance(payload, dict):
        return _unavailable("Job input must be an object", model)
    text = payload.get("text") if isinstance(payload.get("text"), str) else ""
    parsed = normalize_parsed(payload.get("parsed"))
    market_price = _num(payload.get("market_price"))
    checks = compute_checks(parsed, market_price)
    images_raw = payload.get("images") if isinstance(payload.get("images"), list) else []
    allowed = [u.strip() for u in images_raw if is_allowed_image_url(u)]
    images = list(dict.fromkeys(allowed))[:MAX_IMAGES]
    if not text.strip() and not images:
        return _unavailable("Job input has no post text and no Telegram image URL", model, 0, checks)
    if ask is None:
        return _unavailable("No vision model runtime is configured", model, 0, checks)
    prompt = build_prompt(text, parsed, checks, len(images), len(images))
    try:
        raw = ask(prompt, images)
    except Exception as exc:  # fail closed: never crash the worker, never approve on error
        return _unavailable(f"Vision model call failed: {type(exc).__name__}: {exc}"[:300], model, 0, checks)
    return parse_review(raw, model, len(images), checks)


def handler(job: dict[str, Any]) -> dict[str, Any]:
    """Runpod Serverless entry point. job['input'] is the signal payload."""
    model_id = vision_model()
    payload = job.get("input") if isinstance(job, dict) else None
    return review(payload, lambda prompt, urls: ask_model(prompt, urls, model_id), model_id)


def worker_config() -> dict[str, Any]:
    return {"handler": handler}


def selftest() -> int:
    """Local check without a key, GPU or model download."""
    sample = {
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
        "images": ["https://cdn4.telegram-cdn.org/file/chart.jpg", "https://example.com/not-allowed.jpg"],
    }
    reply = json.dumps({"verdict": "take", "confidence": 78, "summary": "Clean long signal.", "reasons": ["levels valid"], "image_read": ""})
    result = review(sample, lambda prompt, images: reply, vision_model())
    assert result["verdict"] == "take", result
    assert result["confidence"] == 0.78, result
    assert result["images_read"] == 1, result
    assert result["checks"]["stopLossSide"] == "valid", result
    assert result["checks"]["targetsSide"] == "valid", result
    assert result["checks"]["rewardRisk"] == 2.57, result
    bad = review(sample, lambda prompt, images: "not json", vision_model())
    assert bad["verdict"] == "unavailable", bad
    none = review({"text": "hello"}, None, vision_model())
    assert none["verdict"] == "unavailable", none
    print(f"selftest OK: runpod {getattr(runpod, '__version__', '?')}, model {vision_model()}")
    return 0


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        raise SystemExit(selftest())
    runpod.serverless.start(worker_config())
