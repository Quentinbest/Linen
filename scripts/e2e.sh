#!/usr/bin/env bash
# Run the in-app end-to-end suite (or any spike), on the current desktop.
# Usage: scripts/e2e.sh [spike, default r] [check-id regex] [app arguments]
#   LINEN_SPACE=2 scripts/e2e.sh     on Desktop 2, off the screen in use (optional
#                                    since the owner's 2026-09-29 instruction)
#   scripts/e2e.sh r '^(A1|E6)'      only matching checks
#   scripts/e2e.sh r '^scrollbar-survey$' -AppleShowScrollBars WhenScrolling
#                                    arguments after the regex go to the app; AppKit
#                                    reads these as defaults for this run only
# Build first: LINEN_SPIKES=1 pnpm tauri build --no-bundle --features spikes \
#              --config src-tauri/tauri.spikes.conf.json
set -euo pipefail
# caffeinate -d: a sleeping display stops WebKit's display link, and with it
# requestAnimationFrame, so a run longer than the display-sleep delay stalls when
# nobody is at the Mac (seen 2026-09-26: a 100 s stall). Only while the run lasts.
cd "$(dirname "$0")/.."
# Only a test build honours LINEN_DATA_DIR. Any other build (a release bundle's
# `pnpm tauri build` leaves one here) would open the real library, so refuse it.
if ! strings src-tauri/target/release/linen 2>/dev/null | grep -F spike_capture >/dev/null; then
  echo "src-tauri/target/release/linen is not a test build; build it first (see above)." >&2
  exit 1
fi
DATA=$(mktemp -d)
SPIKE="${1:-r}"
ONLY="${2:-}"
if [ $# -gt 2 ]; then shift 2; else set --; fi
# Capture cleanliness BEFORE launching linen, because the suite itself writes
# docs/spikes/raw/e2e-reader.json and docs/visual/app/dx*.png during the run.
TREE_CLEAN=1
if [ -n "$(git status --porcelain)" ]; then
  TREE_CLEAN=0
fi
START_EPOCH=$(date +%s)
RUN_RC=0
LINEN_SPACE="${LINEN_SPACE:-}" LINEN_DATA_DIR="$DATA" LINEN_SPIKE="$SPIKE" \
  LINEN_E2E_ONLY="$ONLY" LINEN_SPIKE_TIMEOUT="${LINEN_SPIKE_TIMEOUT:-3000}" \
  caffeinate -di ./src-tauri/target/release/linen "$@" || RUN_RC=$?

# Write a full-suite verification receipt for check-release-ready.py --strict (WF8).
# Filtered runs, non-default spikes, safe-mode/custom-repo runs, and dirty trees never
# produce a passing receipt; a failed default run removes any stale receipt for HEAD.
if [ "$SPIKE" = "r" ] && [ -z "$ONLY" ] && [ "${LINEN_LOCALE:-en}" = "en" ] &&
  [ -z "${LINEN_SAFE_MODE:-}" ] && [ -z "${LINEN_REPO:-}" ]; then
  COMMIT=$(git rev-parse HEAD)
  RECEIPT_PATH=".local/e2e-receipt-${COMMIT}.json"
  if [ "$RUN_RC" -ne 0 ]; then
    rm -f "$RECEIPT_PATH"
    echo "e2e.sh: suite exited with code $RUN_RC; stale receipt cleared" >&2
    exit "$RUN_RC"
  fi
  if [ "$TREE_CLEAN" -ne 1 ]; then
    rm -f "$RECEIPT_PATH"
    echo "e2e.sh: working tree was dirty before run; no receipt written" >&2
    exit 0
  fi
  # R4 / WF8: bind the receipt commit to the executable that actually ran.
  # Drain strings output with `grep -F ... >/dev/null` (not `-q`) so pipefail never trips on SIGPIPE.
  if ! strings src-tauri/target/release/linen 2>/dev/null | grep -F "LINEN_BUILD_COMMIT=${COMMIT}" >/dev/null; then
    rm -f "$RECEIPT_PATH"
    echo "e2e.sh: src-tauri/target/release/linen was not built from HEAD (${COMMIT}); rebuild before issuing a receipt" >&2
    exit 0
  fi
  mkdir -p .local
  python3 - "$COMMIT" "$START_EPOCH" "$RECEIPT_PATH" <<'PY'
import datetime
import json
import os
import sys

commit = sys.argv[1]
start_epoch = int(sys.argv[2])
receipt_path = sys.argv[3]
report_path = os.path.join("docs", "spikes", "raw", "e2e-reader.json")


def clear_stale() -> None:
    if os.path.exists(receipt_path):
        os.unlink(receipt_path)


if not os.path.isfile(report_path):
    clear_stale()
    print("e2e.sh: missing docs/spikes/raw/e2e-reader.json; no receipt written", file=sys.stderr)
    sys.exit(0)

mtime = os.path.getmtime(report_path)
if mtime < start_epoch - 2:
    clear_stale()
    print("e2e.sh: e2e-reader.json was not updated by this run; no receipt written", file=sys.stderr)
    sys.exit(0)

with open(report_path, "r", encoding="utf-8") as fh:
    report = json.load(fh)

criteria = report.get("criteria", [])
passed = [c["id"] for c in criteria if c.get("verdict") == "pass"]
failed = [c["id"] for c in criteria if c.get("verdict") != "pass"]
no_uncaught = "D1-no-uncaught-errors" in passed

if failed or not no_uncaught or not passed:
    clear_stale()
    print(
        f"e2e.sh: suite did not pass cleanly ({len(passed)} passed, {len(failed)} failed, "
        f"noUncaughtErrors={no_uncaught}); stale receipt cleared",
        file=sys.stderr,
    )
    sys.exit(0)

receipt = {
    "commit": commit,
    "timestamp": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "filtered": False,
    "passed": passed,
    "failed": failed,
    "noUncaughtErrors": no_uncaught,
}
with open(receipt_path, "w", encoding="utf-8") as fh:
    json.dump(receipt, fh, indent=2)
    fh.write("\n")
print(f"e2e.sh: wrote receipt {receipt_path} ({len(passed)}/{len(criteria)} passed)")
PY
fi
exit "$RUN_RC"
