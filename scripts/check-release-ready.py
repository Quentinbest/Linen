#!/usr/bin/env python3
"""Verify release acceptance readiness before publishing a draft release (WF8).

Checks:
1. Parses Markdown tables in the release acceptance doc (`docs/releases/vX.Y.Z.md`)
   and rejects any row with a blank, TBD/placeholder, or failed `Result` cell.
2. In `--strict` mode, also requires a valid, non-filtered E2E receipt JSON in
   `<receipt-dir>` (default `<repo-root>/.local/e2e-receipt-<sha>.json`) matching
   the commit SHA recorded in the release doc (or `HEAD`) with zero failures and
   `noUncaughtErrors: true`.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

PLACEHOLDER_EXACT_RE = re.compile(
    r"^(?:n/?a|none|unknown|to be filled in.*|[-–—?]+|<[^>]+>)$",
    re.IGNORECASE,
)
PLACEHOLDER_TOKEN_RE = re.compile(
    r"\b(?:tbd|todo|pending|wip|skipped|untested|unverified|not\s+run|did\s+not\s+(?:run|test))\b",
    re.IGNORECASE,
)
PASS_PREFIX_RE = re.compile(
    r"^(?:pass(?:ed)?|ok|✓|✅)(?:\b|[\s—–:,(/-]|$)",
    re.IGNORECASE,
)
ZERO_NEGATIVE_RE = re.compile(
    r"\b(?:0|no|zero)\s+(?:errors?|failures?|crashes?|failed)\b",
    re.IGNORECASE,
)
FAIL_PREFIX_RE = re.compile(
    r"^(?:fail(?:ed|ing|ure)?|error|broken|blocked|rejected|withdrawn|✗|✘|❌)\b",
    re.IGNORECASE,
)
FAIL_TOKEN_RE = re.compile(
    r"\b(?:fail(?:ed|ing|ure)?|errors?|crash(?:ed|es|ing)?|broken|blocked|rejected|withdrawn)\b",
    re.IGNORECASE,
)
HEX_SHA_RE = re.compile(r"\b([0-9a-f]{7,40})\b", re.IGNORECASE)
SEPARATOR_CELL_RE = re.compile(r"^:?-{3,}:?$")


def split_md_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|") and not stripped.endswith(r"\|"):
        stripped = stripped[:-1]
    cells: list[str] = []
    buf: list[str] = []
    escaped = False
    for ch in stripped:
        if escaped:
            buf.append(ch)
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == "|":
            cells.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if escaped:
        buf.append("\\")
    cells.append("".join(buf).strip())
    return cells


def is_separator_row(cells: list[str]) -> bool:
    return bool(cells) and all(SEPARATOR_CELL_RE.match(c.replace(" ", "")) for c in cells)


def classify_result_cell(cell: str) -> str | None:
    """Return an error reason if `cell` is blank, placeholder, failure, or not a clear pass."""
    if not cell or PLACEHOLDER_EXACT_RE.match(cell) or PLACEHOLDER_TOKEN_RE.search(cell):
        return f"Result cell is blank or placeholder ({cell!r})"
    if FAIL_PREFIX_RE.match(cell):
        return f"Result cell indicates failure ({cell!r})"
    cleaned = ZERO_NEGATIVE_RE.sub("", cell)
    if FAIL_TOKEN_RE.search(cleaned):
        return f"Result cell indicates failure ({cell!r})"
    if not PASS_PREFIX_RE.match(cell):
        return f"Result cell does not record a clear pass ({cell!r})"
    return None


def check_acceptance_tables(markdown: str) -> list[str]:
    errors: list[str] = []
    lines = markdown.splitlines()
    found_result_table = False
    checked_rows = 0

    i = 0
    while i < len(lines):
        if "|" in lines[i] and i + 1 < len(lines) and "|" in lines[i + 1]:
            headers = split_md_row(lines[i])
            sep = split_md_row(lines[i + 1])
            if len(headers) >= 2 and len(sep) == len(headers) and is_separator_row(sep):
                result_idx = next(
                    (idx for idx, h in enumerate(headers) if h.strip().lower() == "result"),
                    None,
                )
                i += 2
                if result_idx is not None:
                    found_result_table = True
                while i < len(lines) and lines[i].strip().startswith("|"):
                    row_num = i + 1
                    row = split_md_row(lines[i])
                    if result_idx is not None:
                        checked_rows += 1
                        label = row[0] if row else f"line {row_num}"
                        cell = row[result_idx].strip() if result_idx < len(row) else ""
                        reason = classify_result_cell(cell)
                        if reason is not None:
                            errors.append(f"line {row_num} (scenario {label}): {reason}")
                    i += 1
                continue
        i += 1

    if not found_result_table:
        errors.append("no Markdown table with a 'Result' column found in release doc")
    elif checked_rows == 0:
        errors.append("Result table contains zero scenario rows")

    return errors


def extract_doc_commit(markdown: str) -> str | None:
    for line in markdown.splitlines():
        if "**Release commit:**" not in line and "Release commit:" not in line:
            continue
        after = line.split("Release commit:", 1)[1]
        # Stop at the inline separator (`·`) so Draft link SHAs/numbers aren't picked up.
        segment = after.split("·", 1)[0]
        match = HEX_SHA_RE.search(segment)
        if match:
            return match.group(1).lower()
    return None


def git_head_sha(repo_root: Path) -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=str(repo_root),
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return out.lower() if HEX_SHA_RE.fullmatch(out) else None
    except (OSError, subprocess.CalledProcessError):
        return None


def sha_matches(expected: str, actual: str) -> bool:
    expected = expected.lower()
    actual = actual.lower()
    if expected == actual:
        return True
    if len(expected) >= 7 and actual.startswith(expected):
        return True
    if len(actual) >= 7 and expected.startswith(actual):
        return True
    return False


def find_receipt(
    receipt_dir: Path, target_sha: str
) -> tuple[Path | None, dict[str, Any] | None, str | None]:
    if not receipt_dir.is_dir():
        return None, None, f"receipt directory does not exist: {receipt_dir}"

    candidates: list[Path] = []
    exact = receipt_dir / f"e2e-receipt-{target_sha}.json"
    if exact.is_file():
        candidates.append(exact)
    for path in sorted(receipt_dir.glob("e2e-receipt-*.json")):
        if path == exact:
            continue
        stem_sha = path.stem.removeprefix("e2e-receipt-").lower()
        if sha_matches(target_sha, stem_sha):
            candidates.append(path)

    if not candidates:
        return (
            None,
            None,
            f"missing E2E receipt for commit {target_sha} in {receipt_dir} "
            f"(expected e2e-receipt-{target_sha}.json from a full `scripts/e2e.sh` run)",
        )

    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            return path, None, f"invalid JSON in receipt {path}: {exc}"
        if not isinstance(data, dict):
            return path, None, f"receipt {path} must be a JSON object"
        commit = data.get("commit")
        if isinstance(commit, str) and sha_matches(target_sha, commit):
            return path, data, None

    return None, None, f"no receipt in {receipt_dir} records commit {target_sha}"


def expected_default_check_ids(repo_root: Path, target_sha: str) -> tuple[list[str] | None, str | None]:
    """Return expected default E2E check IDs for `target_sha` via scripts/check-counts.mjs (WF8)."""
    script = repo_root / "scripts" / "check-counts.mjs"
    if not script.is_file():
        return None, f"missing check inventory script: {script}"
    cmd = ["node", str(script), "--list-default-ids"]
    if target_sha:
        # Use target_sha's src/spikes/e2e.ts when available in git history.
        has_commit = subprocess.run(
            ["git", "cat-file", "-e", f"{target_sha}:src/spikes/e2e.ts"],
            cwd=str(repo_root),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if has_commit.returncode == 0:
            cmd.append(target_sha)
    try:
        out = subprocess.check_output(
            cmd,
            cwd=str(repo_root),
            stderr=subprocess.PIPE,
            text=True,
        )
        ids = json.loads(out)
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as exc:
        return None, f"failed to read expected E2E check IDs for {target_sha}: {exc}"
    if not isinstance(ids, list) or not ids or not all(isinstance(x, str) and x for x in ids):
        return None, f"invalid expected E2E check IDs list from {script}"
    return ids, None


def validate_receipt(
    path: Path,
    data: dict[str, Any],
    target_sha: str,
    expected_ids: list[str] | None = None,
) -> list[str]:
    errors: list[str] = []
    commit = data.get("commit")
    if (
        not isinstance(commit, str)
        or not HEX_SHA_RE.fullmatch(commit)
        or not sha_matches(target_sha, commit)
    ):
        errors.append(f"{path}: receipt commit {commit!r} does not match target {target_sha!r}")

    timestamp = data.get("timestamp")
    if not isinstance(timestamp, str) or not timestamp.strip():
        errors.append(f"{path}: receipt is missing a UTC ISO-8601 timestamp")

    if "filtered" not in data or data.get("filtered") is not False:
        errors.append(
            f"{path}: receipt must explicitly set filtered == false in --strict mode"
        )

    passed = data.get("passed")
    if isinstance(passed, list) and all(isinstance(x, str) and x for x in passed):
        passed_count = len(passed)
        if "D1-no-uncaught-errors" not in passed:
            errors.append(
                f"{path}: receipt passed list must include 'D1-no-uncaught-errors'"
            )
        seen: set[str] = set()
        dups: list[str] = []
        for check_id in passed:
            if check_id in seen:
                dups.append(check_id)
            seen.add(check_id)
        if dups:
            errors.append(f"{path}: receipt contains duplicate passed check IDs: {sorted(set(dups))}")
        if expected_ids is not None:
            expected_set = set(expected_ids)
            missing = sorted(expected_set - seen)
            unexpected = sorted(seen - expected_set)
            if missing:
                preview = missing[:10]
                suffix = f" (+{len(missing) - 10} more)" if len(missing) > 10 else ""
                errors.append(
                    f"{path}: receipt is missing {len(missing)} expected default check(s): {preview}{suffix}"
                )
            if unexpected:
                preview = unexpected[:10]
                suffix = f" (+{len(unexpected) - 10} more)" if len(unexpected) > 10 else ""
                errors.append(
                    f"{path}: receipt has {len(unexpected)} unexpected check(s): {preview}{suffix}"
                )
    else:
        passed_count = -1
        errors.append(
            f"{path}: receipt passed must be a non-empty list of check IDs including 'D1-no-uncaught-errors', got {passed!r}"
        )
    if isinstance(passed, list) and passed_count <= 0:
        errors.append(f"{path}: receipt must record passed checks (> 0), got {passed!r}")

    failed = data.get("failed")
    if isinstance(failed, list):
        failed_count = len(failed)
    elif isinstance(failed, int) and not isinstance(failed, bool):
        failed_count = failed
    else:
        failed_count = -1
    if failed_count != 0:
        errors.append(f"{path}: receipt must have 0 failed checks, got {failed!r}")

    if data.get("noUncaughtErrors") is not True:
        errors.append(
            f"{path}: receipt must have noUncaughtErrors == true (D1-no-uncaught-errors passed)"
        )

    return errors


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Check release acceptance doc completeness and (with --strict) full E2E receipt.",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Also require a passing, non-filtered E2E receipt matching the release commit.",
    )
    parser.add_argument(
        "--receipt-dir",
        default=None,
        help="Directory holding e2e-receipt-<sha>.json files (default: <repo-root>/.local).",
    )
    parser.add_argument(
        "--commit",
        default=None,
        help="Override target commit SHA for receipt matching.",
    )
    parser.add_argument("release_doc", help="Path to docs/releases/vX.Y.Z.md")
    args = parser.parse_args(argv)

    doc_path = Path(args.release_doc)
    if not doc_path.is_file():
        print(f"check-release-ready: release doc not found: {doc_path}", file=sys.stderr)
        return 1

    markdown = doc_path.read_text(encoding="utf-8")
    errors = check_acceptance_tables(markdown)

    receipt_summary = ""
    if args.strict:
        repo_root = Path(__file__).resolve().parent.parent
        doc_commit = extract_doc_commit(markdown)
        if args.commit:
            target_sha = args.commit.lower()
            if not doc_commit:
                errors.append(
                    f"release doc is missing a 'Release commit:' SHA matching --commit {target_sha!r}"
                )
            elif not sha_matches(target_sha, doc_commit):
                errors.append(
                    f"release doc commit {doc_commit!r} does not match --commit {target_sha!r}"
                )
        else:
            target_sha = doc_commit or git_head_sha(repo_root)
        if not target_sha:
            errors.append("could not determine target commit SHA from release doc or git HEAD")
        else:
            if args.receipt_dir is None:
                receipt_dir = repo_root / ".local"
            else:
                receipt_dir = Path(args.receipt_dir)
                if not receipt_dir.is_absolute():
                    receipt_dir = Path.cwd() / receipt_dir
            receipt_path, receipt_data, find_err = find_receipt(receipt_dir, target_sha)
            if find_err:
                errors.append(find_err)
            elif receipt_path is not None and receipt_data is not None:
                expected_ids, ids_err = expected_default_check_ids(repo_root, target_sha)
                if ids_err:
                    errors.append(ids_err)
                else:
                    errors.extend(
                        validate_receipt(receipt_path, receipt_data, target_sha, expected_ids)
                    )
                    receipt_summary = f", receipt {receipt_path.name} verified"

    if errors:
        print(f"check-release-ready: FAILED for {doc_path}:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    mode = "strict" if args.strict else "doc-only"
    print(f"check-release-ready: ok ({mode}, {doc_path}{receipt_summary})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
