#!/usr/bin/env bash
# PR-13: unattended real-world EPUB corpus smoke runner.
# Usage:
#   scripts/corpus-smoke.sh [epub-dir] [--limit N] [--out report.json]
#
# Drives the real Linen spikes binary (against a throwaway LINEN_DATA_DIR) through
# import, open, 5-chapter navigation, in-book search, and annotation export for every
# .epub in [epub-dir] (defaults to corpus/cache).
#
# Build first:
#   LINEN_SPIKES=1 pnpm tauri build --no-bundle --features spikes \
#     --config src-tauri/tauri.spikes.conf.json
set -euo pipefail

cd "$(dirname "$0")/.."

CORPUS_DIR="corpus/cache"
LIMIT=""
OUT_PATH=""

while [ $# -gt 0 ]; do
  case "$1" in
    --limit)
      LIMIT="${2:-}"
      [ -n "$LIMIT" ] || { echo "corpus-smoke: --limit requires a positive integer" >&2; exit 2; }
      shift 2
      ;;
    --out)
      OUT_PATH="${2:-}"
      [ -n "$OUT_PATH" ] || { echo "corpus-smoke: --out requires a file path" >&2; exit 2; }
      shift 2
      ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    -*)
      echo "corpus-smoke: unknown option: $1" >&2
      exit 2
      ;;
    *)
      CORPUS_DIR="$1"
      shift
      ;;
  esac
done

if [ ! -d "$CORPUS_DIR" ]; then
  echo "corpus-smoke: directory not found: $CORPUS_DIR" >&2
  exit 1
fi

if ! strings src-tauri/target/release/linen 2>/dev/null | grep -F spike_capture >/dev/null; then
  echo "corpus-smoke: src-tauri/target/release/linen is not a spikes test build; build it first." >&2
  exit 1
fi

DATA=$(mktemp -d)
trap 'rm -rf "$DATA"' EXIT

ABS_CORPUS=$(cd "$CORPUS_DIR" && pwd)
RUN_RC=0
LINEN_DATA_DIR="$DATA" \
  LINEN_SPIKE="corpus" \
  LINEN_CORPUS_DIR="$ABS_CORPUS" \
  LINEN_CORPUS_LIMIT="$LIMIT" \
  LINEN_SPIKE_TIMEOUT="${LINEN_SPIKE_TIMEOUT:-3600}" \
  caffeinate -di ./src-tauri/target/release/linen || RUN_RC=$?

REPORT="docs/spikes/raw/corpus-smoke.json"
if [ ! -f "$REPORT" ]; then
  echo "corpus-smoke: missing report $REPORT (exit $RUN_RC)" >&2
  exit 1
fi

if [ -n "$OUT_PATH" ]; then
  mkdir -p "$(dirname "$OUT_PATH")"
  cp "$REPORT" "$OUT_PATH"
fi

python3 - "$REPORT" <<'PY'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)

criteria = data.get("criteria", [])
passed = [c for c in criteria if c.get("verdict") == "pass"]
failed = [c for c in criteria if c.get("verdict") != "pass"]
total_ms = data.get("raw", {}).get("totalMs", 0)
total_books = data.get("raw", {}).get("totalBooks", 0)

print(
    f"corpus-smoke: {len(passed)}/{len(criteria)} passed "
    f"({total_books} books, {total_ms / 1000:.1f}s total)"
)
if failed:
    for item in failed:
        print(f"  FAIL {item.get('id')}: {item.get('evidence')}", file=sys.stderr)
    sys.exit(1)
PY

exit "$RUN_RC"
