#!/usr/bin/env python3
"""Release automation for micrybrowser.

Both packages carry the SunBrowser manifest their release was tested with inside
their code (javascript/src/manifest.json, imported by the build;
python/micrybrowser/_manifest.py) so bundlers and frozen executables keep it,
and share one version (javascript/package.json + javascript/src/version.ts,
python/micrybrowser/_version.py).

Subcommands:
    check
        Fail unless both packages carry the same manifest, WebGL presets and version.
    plan --candidate candidate.json
        Merge newer discovered builds into the packaged manifest and emit the
        manifest to test plus what to publish (GitHub step outputs).
    stage --manifest test-manifest.json
        Write the manifest to test into both packages: the packages run only the
        SunBrowser builds of their own manifest.
    apply --manifest test-manifest.json --chrome-version PLATFORM=VERSION... --version X.Y.Z
        Write the tested manifest (Chrome versions observed by the detection
        suites) into both packages and set the new version.
    set-version X.Y.Z
        Set the version of both packages (manual release of code changes).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS_PACKAGE = ROOT / "javascript" / "package.json"
JS_VERSION = ROOT / "javascript" / "src" / "version.ts"
JS_MANIFEST = ROOT / "javascript" / "src" / "manifest.json"
PY_VERSION = ROOT / "python" / "micrybrowser" / "_version.py"
PY_MANIFEST = ROOT / "python" / "micrybrowser" / "_manifest.py"
JS_WEBGL_PRESETS = ROOT / "javascript" / "src" / "webgl-presets.json"
PY_WEBGL_PRESETS = ROOT / "python" / "micrybrowser" / "_webgl_presets.py"
PLATFORMS = ("windows-x64", "linux-x64")
PACKAGE_NAME = "micrybrowser"
VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
JS_VERSION_RE = re.compile(r'^export const WRAPPER_VERSION = "([^"]+)";$', re.MULTILINE)
PY_VERSION_RE = re.compile(r'^__version__ = "([^"]+)"$', re.MULTILINE)
PY_MANIFEST_RE = re.compile(r'^MANIFEST = json\.loads\(\n    r"""\n(.*)\n"""\n\)$', re.MULTILINE | re.DOTALL)
PY_WEBGL_PRESETS_RE = re.compile(r'^WEBGL_PRESETS = json\.loads\(\n    r"""\n(.*)\n"""\n\)$', re.MULTILINE | re.DOTALL)
# Each package ships its own copy of these; the repository root holds the source.
PACKAGE_FILES = ("LICENSE", "THIRD_PARTY_NOTICES.md")


def load_json(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: Path, data: dict) -> None:
    with path.open("w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")


def read_version(path: Path, pattern: re.Pattern[str]) -> str:
    match = pattern.search(path.read_text(encoding="utf-8"))
    if not match:
        raise SystemExit(f"{path}: version not found")
    return match.group(1)


def replace_in(path: Path, pattern: re.Pattern[str], value: str) -> None:
    text = path.read_text(encoding="utf-8")
    match = pattern.search(text)
    if not match:
        raise SystemExit(f"{path}: pattern not found")
    with path.open("w", encoding="utf-8", newline="\n") as f:
        f.write(text[: match.start(1)] + value + text[match.end(1) :])


def read_py_json(path: Path, pattern: re.Pattern[str]) -> dict:
    match = pattern.search(path.read_text(encoding="utf-8"))
    if not match:
        raise SystemExit(f"{path}: JSON constant not found")
    return json.loads(match.group(1))


def write_manifests(manifest: dict) -> None:
    write_json(JS_MANIFEST, manifest)
    replace_in(PY_MANIFEST, PY_MANIFEST_RE, json.dumps(manifest, indent=2, ensure_ascii=False))


def set_version(version: str) -> None:
    if not VERSION_RE.match(version):
        raise SystemExit(f"Version must be MAJOR.MINOR.PATCH, got {version!r}")
    package = load_json(JS_PACKAGE)
    package["version"] = version
    write_json(JS_PACKAGE, package)
    replace_in(JS_VERSION, JS_VERSION_RE, version)
    replace_in(PY_VERSION, PY_VERSION_RE, version)


def check() -> str:
    """Return the shared package version; exit when the packages disagree."""
    errors: list[str] = []
    package = load_json(JS_PACKAGE)
    version = package["version"]
    # npm provenance (trusted publishing) rejects a package whose repository differs from the workflow's.
    repo_url = str((package.get("repository") or {}).get("url", ""))
    expected_repo = os.environ.get("GITHUB_REPOSITORY")
    if not repo_url or (expected_repo and f"github.com/{expected_repo}.git" not in repo_url):
        errors.append(f"package.json repository.url {repo_url!r} must point to {expected_repo or 'the GitHub repository'}")
    for path, pattern in ((JS_VERSION, JS_VERSION_RE), (PY_VERSION, PY_VERSION_RE)):
        other = read_version(path, pattern)
        if other != version:
            errors.append(f"version mismatch: package.json {version}, {path.relative_to(ROOT)} {other}")
    if not VERSION_RE.match(version):
        errors.append(f"version must be MAJOR.MINOR.PATCH, got {version!r}")
    js_manifest = load_json(JS_MANIFEST)
    if js_manifest != read_py_json(PY_MANIFEST, PY_MANIFEST_RE):
        errors.append("javascript/src/manifest.json and python/micrybrowser/_manifest.py differ")
    if load_json(JS_WEBGL_PRESETS) != read_py_json(PY_WEBGL_PRESETS, PY_WEBGL_PRESETS_RE):
        errors.append("javascript/src/webgl-presets.json and python/micrybrowser/_webgl_presets.py differ")
    missing = [key for key in PLATFORMS if key not in js_manifest.get("platforms", {})]
    if missing:
        errors.append(f"manifest has no build for {', '.join(missing)}")
    for name in PACKAGE_FILES:
        for package in ("javascript", "python"):
            copy = ROOT / package / name
            if not copy.is_file() or copy.read_bytes() != (ROOT / name).read_bytes():
                errors.append(f"{package}/{name} is missing or differs from {name}")
    if errors:
        raise SystemExit("\n".join(errors))
    return version


def build_order(entry: dict) -> tuple[int, int]:
    return int(entry["kernel"]), int(entry["release"])


def registry_has(url: str, attempts: int = 3) -> bool:
    request = urllib.request.Request(url, headers={"User-Agent": "micrybrowser-release"})
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=30):
                return True
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return False
            if exc.code < 500 or attempt == attempts - 1:
                raise
        except (urllib.error.URLError, TimeoutError):
            # A registry hiccup must not block the release.
            if attempt == attempts - 1:
                raise
        time.sleep(5 * (attempt + 1))
    raise AssertionError("unreachable")


def emit(outputs: dict[str, object]) -> None:
    print(json.dumps(outputs))
    github_output = os.environ.get("GITHUB_OUTPUT")
    if not github_output:
        return
    with open(github_output, "a", encoding="utf-8") as f:
        for key, value in outputs.items():
            f.write(f"{key}={str(value).lower() if isinstance(value, bool) else value}\n")


def plan(candidate_path: Path) -> None:
    version = check()
    current = load_json(JS_MANIFEST)
    candidate = load_json(candidate_path).get("platforms", {})

    platforms: dict[str, dict] = {}
    changed: list[str] = []
    for key in PLATFORMS:
        entry = current["platforms"][key]
        found = candidate.get(key)
        # Only move forward: a build AdsPower pulled from its list is not a release.
        if found and build_order(found) > build_order(entry):
            platforms[key] = {k: v for k, v in found.items() if k != "chrome_version"}
            changed.append(key)
        else:
            platforms[key] = entry
    # One line: GitHub step outputs are `key=value` lines.
    manifest = json.dumps({**current, "platforms": platforms}, ensure_ascii=False, separators=(",", ":"))

    on_npm = registry_has(f"https://registry.npmjs.org/{PACKAGE_NAME}/{version}")
    on_pypi = registry_has(f"https://pypi.org/pypi/{PACKAGE_NAME}/{version}/json")
    if changed:
        major, minor, patch = VERSION_RE.match(version).groups()  # type: ignore[union-attr]
        next_version = f"{major}.{minor}.{int(patch) + 1}" if on_npm or on_pypi else version
        publish_npm = publish_pypi = True
    else:
        next_version = version
        publish_npm, publish_pypi = not on_npm, not on_pypi
    emit(
        {
            "release": bool(changed) or publish_npm or publish_pypi,
            "changed": " ".join(changed),
            "version": next_version,
            "publish_npm": publish_npm,
            "publish_pypi": publish_pypi,
            "manifest": manifest,
        }
    )


def stage(manifest_path: Path) -> None:
    write_manifests(load_json(manifest_path))


def apply(manifest_path: Path, chrome_versions: dict[str, str], version: str) -> None:
    manifest = load_json(manifest_path)
    failures: list[str] = []
    for key in PLATFORMS:
        entry = manifest["platforms"][key]
        if chrome_versions.get(key):
            entry["chrome_version"] = chrome_versions[key]
        if not str(entry.get("chrome_version", "")).startswith(f"{entry['kernel']}."):
            failures.append(
                f"{key}: chrome_version {entry.get('chrome_version')!r} does not match kernel {entry['kernel']}"
            )
    if failures:
        raise SystemExit("\n".join(failures))
    manifest["updated_at"] = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    write_manifests(manifest)
    set_version(version)
    check()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check")
    plan_parser = commands.add_parser("plan")
    plan_parser.add_argument("--candidate", required=True, type=Path)
    stage_parser = commands.add_parser("stage")
    stage_parser.add_argument("--manifest", required=True, type=Path)
    apply_parser = commands.add_parser("apply")
    apply_parser.add_argument("--manifest", required=True, type=Path)
    apply_parser.add_argument(
        "--chrome-version", action="append", default=[], metavar="PLATFORM=VERSION",
        help="Chrome version a platform's detection suites observed (empty VERSION keeps the manifest's)",
    )
    apply_parser.add_argument("--version", required=True)
    version_parser = commands.add_parser("set-version")
    version_parser.add_argument("version")
    args = parser.parse_args(argv)

    if args.command == "check":
        print(check())
    elif args.command == "plan":
        plan(args.candidate)
    elif args.command == "stage":
        stage(args.manifest)
    elif args.command == "apply":
        chrome_versions = dict(item.split("=", 1) for item in args.chrome_version)
        apply(args.manifest, chrome_versions, args.version)
    else:
        set_version(args.version)
        print(check())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
