"""WF3, WF6–7. Run with python3 -B -m scripts.workflow.inspect at the worktree root."""

import argparse
import json
import subprocess
import sys

from .remote import differences, observe
from .state import candidate, latest


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("task", help="stable task key, e.g. issue-268")
    cli.add_argument("--github", action="store_true", help="read GitHub for this PR or branch")
    cli.add_argument("--pr", type=int, help="known PR number, otherwise use saved number")
    return cli


def snapshot(args):
    revision, previous = latest(args.task)
    saved = previous["remote"]["number"] if previous else None
    if args.pr is not None and args.pr < 1:
        raise ValueError("Invalid PR number.")
    if saved and args.pr and args.pr != saved:
        raise ValueError("PR selection conflicts with task. Reconcile manually.")
    local = candidate()
    remote = observe(local, args.pr or saved, args.github)
    if args.github and candidate() != local:
        raise ValueError("Checkout changed during inspection. Inspect again.")
    return revision, previous, local, remote


def main():
    cli = parser()
    cli.add_argument("--authority", choices=("current", "unknown", "revoked"), default="unknown",
                     help="result of a fresh, independent authority check for this action")
    args = cli.parse_args()
    revision, previous, local, remote = snapshot(args)
    reasons = differences(local, remote, previous)
    if args.authority != "current":
        reasons.insert(0, "stop affected action: authority " + args.authority)
    print(json.dumps({
        "task": args.task, "revision": revision, "reconcile": reasons,
        "local": local, "remote": remote,
        "history_only": previous,
        "limit": "No permission, evidence verdict or merge decision. Verify against sources.",
    }, indent=2))
    return 2 if reasons else 0


def run(command):
    try:
        return command()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(f"Stop and reconstruct manually. {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(run(main))
