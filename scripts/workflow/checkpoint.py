"""WF6, WF17–20. Append a private transition only when local writes are authorized."""

import sys
from datetime import datetime, timezone

from .inspect import parser, run, snapshot
from .state import append


def main():
    cli = parser()
    cli.description = __doc__
    cli.add_argument("--previous", type=int, required=True, help="revision inspected, 0 for new task")
    cli.add_argument("--scope", required=True)
    cli.add_argument("--authority-ref", required=True)
    cli.add_argument("--done", action="append", default=[])
    cli.add_argument("--evidence", action="append", default=[])
    cli.add_argument("--blocker", action="append", default=[])
    cli.add_argument("--next", required=True)
    args = cli.parse_args()
    revision, previous, local, remote = snapshot(args)
    if revision != args.previous:
        raise ValueError("Revision changed. Read the latest checkpoint.")
    if previous and any(previous["local"][k] != local[k] for k in ("branch", "worktree")):
        raise ValueError("Different branch or worktree. Locate the original task.")
    record = {
        "at": datetime.now(timezone.utc).isoformat(),
        "scope": args.scope, "authority_ref": args.authority_ref,
        "done": args.done, "evidence": args.evidence, "blockers": args.blocker,
        "next": args.next, "local": local, "remote": remote,
    }
    path = append(args.task, revision, record)
    print(f"Saved {path} (GitHub: {remote['status']}).")


if __name__ == "__main__":
    sys.exit(run(main))
