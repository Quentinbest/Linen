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

There is no automatic issue pickup, second coordinator, persistent checkpoint or scheduled follow-up in P1. The owner still decides product questions, merges and publishes.

## Verify the entry points

Use the intended checkout. Check the available skills and try the exact name in a fresh session. An explicit-only skill may be absent from an implicit selection list. The [invocation policy](../.agents/skills/linen-outcome/agents/openai.yaml) uses [Codex skill metadata](https://developers.openai.com/codex/skills/#optional-metadata) to disable implicit selection. The [explicit entry](../AGENTS.md#optional-outcome-delegation) also points at the skill file. If the runtime cannot resolve the skill, report that limitation. Reading a file manually can help diagnose discovery but does not prove native activation.

For a repeatable read-only check, run each prompt separately from the worktree root. Single quotes preserve the literal dollar sign in the shell.

```sh
codex exec -s read-only --ephemeral '$linen-outcome Investigate why L10-focus-restore can disappear from a passing filtered in-app run. Use local source only. No edits, network, agent dispatch or app launch.'
codex exec -s read-only --ephemeral '$poteto-mode Check only whether this exact skill resolves here. If available, identify the playbook for a reported defect and verify its file. No dispatch, edits, network or playbook execution.'
```

For the first check look for the actual routing reference and source evidence. For the second distinguish the advertised skill, its readable playbook and execution of that playbook. In the inspected pstack layout `$poteto-mode` selects a dispatcher. `playbooks/bug-fix.md` is a document relative to it. The playbook title is not a command. A project-specific `verify` must target Linen's actual surface. Do not borrow another repository's driver or assume a global hook.

If the requested entry is missing, record the missing capability. Use ordinary Linen checks for work they can substantiate. Preserve all required verification and explicit invocation rules. See [the workflow plan](agent-workflow-plan.md) for which checks remain mandatory.
