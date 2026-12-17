#!/usr/bin/env python3
"""Combine JS and Python detection result files for one platform.

A platform is considered passing only when both wrappers pass. Missing or
unparseable result files count as failures.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def load_result(path: Path) -> dict:
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {"ok": False, "error": "invalid result"}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"missing/invalid result: {exc}"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--platform", required=True)
    parser.add_argument("--js", required=True, type=Path)
    parser.add_argument("--py", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    js = load_result(args.js)
    py = load_result(args.py)
    ok = bool(js.get("ok")) and bool(py.get("ok"))
    chrome_version = js.get("chrome_version") or py.get("chrome_version")
    checks = []
    for prefix, data in (("js", js), ("py", py)):
        for check in data.get("checks") or []:
            checks.append({"wrapper": prefix, **check})
        if not data.get("checks") and data.get("error"):
            checks.append({"wrapper": prefix, "name": "launch", "ok": False, "blocking": True, "details": {"error": data["error"]}})
    combined = {
        "platform": args.platform,
        "ok": ok,
        "chrome_version": chrome_version,
        "js": {"ok": bool(js.get("ok")), "duration_ms": js.get("duration_ms"), "checks": js.get("checks", [])},
        "python": {"ok": bool(py.get("ok")), "duration_ms": py.get("duration_ms"), "checks": py.get("checks", [])},
        "checks": checks,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8", newline="\n") as f:
        json.dump(combined, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(json.dumps({"platform": args.platform, "ok": ok, "chrome_version": chrome_version}))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
