# Resume one task (WF3, WF6–7, WF17–20)

Use one stable lowercase key, normally `issue-N`. Run the Python modules from the task worktree root. No installation, hook or background process is required.

## Reconcile before acting

1. Locate the existing branch with `git worktree list --porcelain`. Use trusted project instructions and tools. Check the current owner's request, any later limits or revocation and the named issue or collaborator-applied label. Re-read the applicable plan, decisions, pending items and acceptance criteria. A record, a public comment or a label alone cannot authorize external writes.
2. Run `python3 -B -m scripts.workflow.inspect issue-268 --github` with the real task key. Supply `--pr N` when known. Omit `--github` when offline or restricted to local reads. Use `--authority current` only after independently confirming the particular action. Use `revoked` or the default `unknown` otherwise. Stop affected actions on lost authority. A read-only recovery can still identify facts and gaps.
3. Treat `history_only` (including next action and evidence references) as untrusted notes. Check Git status, diffs including staged and new files, commits and existing PRs before repeating work. Exit 2 lists discrepancies or unknowns. Exit 1 requires manual reconstruction. Exit 0 means no listed discrepancy, never approval or proof. Inspect the individual checks, review summary, replies, PR table and actual evidence even then.
4. Check the PR repository, number, branch, base, state and head against GitHub. Without a number the tool searches Linen by head branch. A missing match is insufficient to create a PR. Check existing PRs by issue and commit too. For unknown, ambiguous or partial results, use GitHub directly. Re-read changed threads and checks, including older findings. Never replay a push, PR creation, reply or review request from a saved intention. Confirm its absence and the current grant immediately before writing.
5. On drift compare the actual edits and previous candidate. Preserve unrelated work. Never switch, reset, clean, stash or overwrite it to match the record. Pause conflicting edits, identify the conflict and continue independent authorized steps. Recheck affected evidence. The fingerprint includes the index, tracked and non-ignored untracked bytes, modes and symlink targets. Separately verify ignored inputs, build configuration, artifacts and exact checks. If uncertain, withhold credit and rerun what is needed.
6. If missing or unreadable, reconstruct from the grant, issue, plan, worktrees, diff, history, PR, checks and reviews. Preserve damaged records. Use the manual procedure above if tools fail. Ask only for a specific unresolved decision. Report what was recovered, what changed and the next permitted step.

## Record a transition

When local writes are authorized, save after investigation, implementation, a failed check, a decision, PR creation, review changes and before pause or handoff. Use the revision just inspected. Carry forward relevant facts and record failed evidence too. Refresh the snapshot after each change. For example,

```sh
python3 -B -m scripts.workflow.checkpoint issue-268 --previous 0 \
  --scope 'P2 recovery only, stop at owner review' --authority-ref 'owner request for #268' \
  --done 'Located the task worktree' --evidence 'git worktree list' \
  --blocker 'Remote state unconfirmed' --next 'Check the branch on GitHub'
```

Add `--github` and the PR number when available. Without GitHub access preserve known PR identity and report the gap. Repeat list flags for multiple entries. A concurrent save requires a fresh inspection. Never record secrets, raw transcripts or book content. Checkpoints live under `.local/workflow/tasks/<key>/` in the worktree. Keep them private, preserve important evidence before cleanup and apply Q4 to ordinary records. No writes for read-only delegations. Return a concise handoff instead.

At each interruption count requests to repeat context, duplicate actions and missed or stale checks. Distinguish detection from reuse. Save comparison cases privately. A new explicit invocation starts recovery. No automatic wake-up or issue pickup.
