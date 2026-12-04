#!/usr/bin/env bash
# H1: the core app's development-only test driver (the `dds-dev` web trigger, the `dev-driver`
# function and its export) must never reach production. Development keeps it: the live QA suites in
# scripts/qa run on it. Both environments share one manifest, so production gets a stripped copy:
# every block between "# BEGIN DEV-ONLY (H1)" and "# END DEV-ONLY (H1)" in apps/core/manifest.yml, and
# every line marked "DEV-ONLY (H1)" in apps/core/src/index.ts, is removed.
#
# Usage (repo root, Node 24):
#   scripts/release/prepare-core-production.sh --check    # strip into a temp dir, verify, show the diff
#   scripts/release/prepare-core-production.sh --deploy   # strip in place, forge deploy -e production, restore
#
# --deploy restores the original files on exit (also on failure or Ctrl+C). It never commits anything.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CORE="$ROOT/apps/core"
MODE="${1:-}"

strip_manifest() { awk '/# BEGIN DEV-ONLY \(H1\)/{skip=1} !skip{print} /# END DEV-ONLY \(H1\)/{skip=0}' "$1"; }
strip_index() { grep -v 'DEV-ONLY (H1)' "$1"; }

verify() {
  local manifest="$1" index="$2" bad=0
  if grep -nE 'dds-dev|dev-driver|devDriver|DEV-ONLY' "$manifest"; then echo "FAIL: dev-only entries left in the manifest" >&2; bad=1; fi
  if grep -nE 'devDriver|dev-driver' "$index"; then echo "FAIL: the dev driver is still exported" >&2; bad=1; fi
  # The stripped manifest must still be valid YAML with the production modules.
  if ! node -e "const y=require('fs').readFileSync(process.argv[1],'utf8'); if(!/webtrigger:/.test(y)||!/key: ingest-change/.test(y)||!/rovo:mcp|mcp:/.test(y)) process.exit(1)" "$manifest"; then
    echo "FAIL: the stripped manifest lost production modules" >&2; bad=1
  fi
  return $bad
}

case "$MODE" in
  --check)
    TMP="$(mktemp -d)"
    strip_manifest "$CORE/manifest.yml" > "$TMP/manifest.yml"
    strip_index "$CORE/src/index.ts" > "$TMP/index.ts"
    verify "$TMP/manifest.yml" "$TMP/index.ts"
    echo "Removed from manifest.yml:"; diff "$CORE/manifest.yml" "$TMP/manifest.yml" | grep '^<' | sed 's/^< /  /' || true
    echo "Removed from src/index.ts:"; diff "$CORE/src/index.ts" "$TMP/index.ts" | grep '^<' | sed 's/^< /  /' || true
    echo "OK: production manifest and entry point are free of the dev driver."
    rm -rf "$TMP"
    ;;
  --deploy)
    BACKUP="$(mktemp -d)"
    cp "$CORE/manifest.yml" "$BACKUP/manifest.yml"
    cp "$CORE/src/index.ts" "$BACKUP/index.ts"
    restore() { cp "$BACKUP/manifest.yml" "$CORE/manifest.yml"; cp "$BACKUP/index.ts" "$CORE/src/index.ts"; rm -rf "$BACKUP"; echo "Restored the development manifest and entry point."; }
    trap restore EXIT
    strip_manifest "$BACKUP/manifest.yml" > "$CORE/manifest.yml"
    strip_index "$BACKUP/index.ts" > "$CORE/src/index.ts"
    verify "$CORE/manifest.yml" "$CORE/src/index.ts"
    cd "$CORE"
    pnpm run prebuild:packages
    forge lint
    forge deploy -e production --non-interactive
    ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
