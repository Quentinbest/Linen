# Delegating one Linen outcome

[P1 plan](agent-workflow-plan.md#4-stages-and-delivery) · [Moltke's instructions](../.agents/skills/linen-outcome/SKILL.md) · [Routing reference](../.agents/skills/linen-outcome/references/routing.md) · [Trial evidence](agent-workflow-status.md)

Open the checkout containing the skill in a fresh Codex session. Start the request with `$linen-outcome`. Give the issue or approved stage, the outcome and any limits on writes. The owner can authorize a whole PR cycle once, or stop at a local result.

```text
$linen-outcome Investigate why the named in-app filter returned 4/4
for five requested IDs. Report the cause and limits. Read only.

$linen-outcome Complete the approved stage named in this request.
Open its PR and handle CI and review replies for this PR only.
Leave merge and publication to me.
```

Replace the stage description with an actual stage and issue. For a new feature, the first deliverable is a plan. A task grant does not authorize its siblings. Ordinary prompts keep the existing workflow. Claude Code's [execute-plan](../.claude/skills/execute-plan/SKILL.md) still requires its own explicit invocation.

## What to expect

Moltke works in the active session. It checks authority, rules and worktree state, chooses the next procedure and identifies the evidence required. It follows failures to their cause within scope. It returns the candidate, results and gaps, independent findings and any decision needed. A handoff can be a diagnosis, a local patch or a reviewed PR. A missing required reviewer prevents a readiness claim.

A private checkpoint helps the next invocation resume. There is no automatic issue pickup, second coordinator or scheduled follow-up. The owner still decides product questions, merges and publishes.

## Verify the entry points

Use the intended checkout. Check the available skills and try the exact name in a fresh session. An explicit-only skill may be absent from an implicit selection list. The [invocation policy](../.agents/skills/linen-outcome/agents/openai.yaml) uses [Codex skill metadata](https://developers.openai.com/codex/skills/#optional-metadata) to disable implicit selection. The [explicit entry](../AGENTS.md#optional-outcome-delegation) also points at the skill file. If the runtime cannot resolve the skill, report that limitation. Reading a file manually can help diagnose discovery but does not prove native activation.

For a repeatable read-only check, run each prompt separately from the worktree root. Single quotes preserve the literal dollar sign in the shell.

```sh
codex exec -s read-only --ephemeral '$linen-outcome Investigate why L10-focus-restore can disappear from a passing filtered in-app run. Use local source only. No edits, network, agent dispatch or app launch.'
codex exec -s read-only --ephemeral '$poteto-mode Check only whether this exact skill resolves here. If available, identify the playbook for a reported defect and verify its file. No dispatch, edits, network or playbook execution.'
```

For the first check look for the actual routing reference and source evidence. For the second distinguish the advertised skill, its readable playbook and execution of that playbook. In the inspected pstack layout `$poteto-mode` selects a dispatcher. `playbooks/bug-fix.md` is a document relative to it. The playbook title is not a command. A project-specific `verify` must target Linen's actual surface. Do not borrow another repository's driver or assume a global hook.

If the requested entry is missing, record the missing capability. Use ordinary Linen checks for work they can substantiate. Preserve all required verification and explicit invocation rules. See [the workflow plan](agent-workflow-plan.md) for which checks remain mandatory.

## Resume in the task worktree

After a pause, open the same worktree in a new session. For example,

```text
$linen-outcome Resume issue-268. Report what changed and the next safe action. Read only.
```

A task key locates history. The current request and original grant determine which actions are still permitted. Narrowing the request to local reads leaves GitHub state unknown. To continue implementation or delivery, ensure the applicable grant is available to that session. A missing grant blocks the affected action.

Moltke follows the [recovery procedure](../.agents/skills/linen-outcome/references/recovery.md). With local write permission, it appends private JSON revisions to `.local/workflow/tasks/<key>/`. Keep the worktree and preserve important evidence before cleanup. Keep ordinary records for 30 days (Q4). Never publish the raw report. The worktree path, file names and notes are private.

To inspect without saving, run from the worktree root with Python 3.9 or newer. Omit `--github` for local reads only. GitHub observations use the authenticated `gh` CLI with a bounded read-only query against Quentinbest/Linen.

```sh
python3 -B -m scripts.workflow.inspect issue-268 --github
python3 -B -m unittest scripts.workflow.test_recovery
```

The first command deliberately defaults to unknown authority. It can return findings even when GitHub is unavailable. Reconcile against the original request, current Git state, issue, PR, checks and reviews. If tooling or records are missing, follow those same sources manually. Never discard local changes to recreate a checkpoint. This stage cannot certify evidence, decide merge readiness or restart work on its own.
