"""Send a Brains Follower signal to the Runpod Serverless reviewer endpoint.

The Runpod API key is optional and is read only from the environment variable
RUNPOD_API_KEY. Without it this script checks the local setup and exits; it
never asks for, prints or stores a key.

  python runpod/client.py --dry-run             # local setup check, no network, no key
  python runpod/client.py --file signal.json    # send a job (needs RUNPOD_API_KEY + RUNPOD_ENDPOINT_ID)

The job JSON has the same shape as the input of handler.py:
  {"text": "...", "parsed": {...}, "market_price": 45000, "images": ["https://...telegram-cdn.org/..."]}
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any, Mapping

import runpod

ENDPOINT_ENV = "RUNPOD_ENDPOINT_ID"
API_KEY_ENV = "RUNPOD_API_KEY"


class ConfigError(RuntimeError):
    """The local configuration is incomplete."""


def load_config(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """Read the optional Runpod key and endpoint id from the environment."""
    env = os.environ if environ is None else environ
    return {
        "api_key": (env.get(API_KEY_ENV) or "").strip(),
        "endpoint_id": (env.get(ENDPOINT_ENV) or "").strip(),
    }


def config_problems(config: Mapping[str, str]) -> list[str]:
    problems: list[str] = []
    if not config["api_key"]:
        problems.append(f"{API_KEY_ENV} is not set")
    if not config["endpoint_id"]:
        problems.append(f"{ENDPOINT_ENV} is not set")
    return problems


def build_endpoint(config: Mapping[str, str]) -> Any:
    """Configure the Runpod Serverless endpoint client from the local config."""
    problems = config_problems(config)
    if problems:
        raise ConfigError("; ".join(problems))
    return runpod.Endpoint(config["endpoint_id"], api_key=config["api_key"])


def load_payload(path: str | None) -> dict[str, Any]:
    if path:
        with open(path, "r", encoding="utf-8") as fh:
            return load_payload_text(fh.read())
    return load_payload_text(sys.stdin.read())


def load_payload_text(raw: str) -> dict[str, Any]:
    try:
        payload = json.loads(raw)
    except ValueError as exc:
        raise ConfigError(f"Job payload is not valid JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise ConfigError("Job payload must be a JSON object")
    return payload


def submit(endpoint: Any, payload: dict[str, Any]) -> Any:
    return endpoint.run_sync(payload)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Send a signal to the Runpod reviewer endpoint.")
    parser.add_argument("--file", help="Path to a signal job JSON file. Default: read stdin.")
    parser.add_argument("--dry-run", action="store_true", help="Check local setup and the payload without a network call or key.")
    args = parser.parse_args(argv)

    config = load_config()
    if args.dry_run:
        problems = config_problems(config)
        state = "ready" if not problems else "local check only (" + "; ".join(problems) + ")"
        print(f"runpod client: {state}")
        print(f"  {API_KEY_ENV}: {'set' if config['api_key'] else 'unset (optional)'}")
        print(f"  {ENDPOINT_ENV}: {'set' if config['endpoint_id'] else 'unset (optional)'}")
        stdin_text = ""
        if not args.file and not sys.stdin.isatty():
            stdin_text = sys.stdin.read()
        if args.file or stdin_text.strip():
            try:
                payload = load_payload(args.file) if args.file else load_payload_text(stdin_text)
            except (ConfigError, OSError) as exc:
                print(f"  payload: invalid ({exc})", file=sys.stderr)
                return 2
            print(f"  payload: object with keys {sorted(payload.keys())}")
        else:
            print("  payload: not checked (pass --file or pipe a job JSON)")
        return 0

    try:
        endpoint = build_endpoint(config)
        payload = load_payload(args.file)
    except (ConfigError, OSError) as exc:
        print(f"runpod client: {exc}. Set the variables in your local env file, then try again.", file=sys.stderr)
        return 2
    try:
        result = submit(endpoint, payload)
    except Exception as exc:  # report the failure; never hide it
        print(f"runpod client: job failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
