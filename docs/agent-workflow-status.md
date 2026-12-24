# Agent workflow — stage evidence

[Plan](agent-workflow-plan.md) · [Parent #264](https://github.com/Quentinbest/Linen/issues/264) · [P0 #266](https://github.com/Quentinbest/Linen/issues/266) · 2026-12-24

## P0 — Baseline for owner review

Scope: WF1, WF5, WF16–18. Inspected the checkout at `4e05e0d`, the available session entry points and ten earlier PRs. The owner selected P0 only. The existing execution path stays in use. No skill, agent, hook, schedule or CI change was activated.

### Entry points and gaps

| Area | Observed in this checkout and session | Consequence |
|---|---|---|
| Instructions | [AGENTS.md](../AGENTS.md) is shared through [CLAUDE.md](../CLAUDE.md). The only tracked skill is [execute-plan](../.claude/skills/execute-plan/SKILL.md), explicitly invoked as `/execute-plan`. The Claude CLI was absent from this shell's PATH. | Preserve opt-in behaviour. A tracked file proves its instructions exist, not that the runtime invoked them. |
| Codex | The current session receives project instructions. Read-only `codex exec` help listed model, profile, resume and review options. The session exposed thread lookup and resumption facilities. No project `.agents/skills/` entry or custom primary-agent selector was observed here. | A resumed conversation still needs a fresh check of authorization and repository state. P1 must demonstrate actual discovery of the proposed `linen-outcome` skill. No custom primary agent was tested. |
| pstack | The session provides fixed role policy. No pstack executable was on PATH, no pstack skill was tracked and none was offered by name in the active skill or tool inventories. | No callable route was demonstrated for How, Why, Feature, Bug Fix, Hillclimb, Architect, Arena, Interrogate, Verify, Thermos, Show-me-your-work, Babysit, Reflect or Automate-me. Verify availability in the intended session before routing. Do not silently replace mandatory review with self-review. |
| Recovery | Git branches and worktrees, issue and PR records, review threads, CI runs and task handoffs are available. The Claude skill describes preserving failed evidence and reporting gaps. | No task checkpoint or autonomous wake-up mechanism was demonstrated. A person currently has to initiate a new delegation or resume a stopped session and supply any missing context. |
| Decisions | An owner-named issue or authorized label selects work. The [rule index](rule-index.md) helps find [decisions](decisions.md) and [pending questions](pending-approvals.md). | The owner chooses product direction, approves plans and controls merge and publication. Keep these decisions separate from prompts that just restart a stalled step. |

**Fixed effort (WF5).** The available model inventory advertised the configured levels. No subagent was dispatched. The session's role policy, not a model default, selects model and effort. Pass the configured effort explicitly. Unmarked roles use high. Implementation, investigation, ordinary judgment, reflection and swarm workers use their specified low setting. Verification follows swarm workers. Thermos, no-comments and an eligible independent trail reviewer use high. Preserve the cross-model requirement. Architect and Arena runners mix unmarked and low entries. Arena cross-judges and Interrogate reviewers retain their high, low and unmarked entries in order. Preserve effort on model fallback. Stop and report a rejected level. Recheck the supplied role table at dispatch rather than maintaining another model configuration here.

### Existing checks and handoffs

- **Local.** Before each commit [local CI](../scripts/ci-local.sh) runs formatting, lint, Svelte and TypeScript checks, Vitest, design and rule exports, Rust formatting and Clippy with warnings denied, corpus preparation and Rust tests with the corpus required. `--full` adds Playwright. A defect needs a failing-before and passing-after check.
- **Behaviour.** The [in-app suite](development.md#the-in-app-end-to-end-suite-macos-has-no-webdriver-for-tauri) needs a test build and a disposable library. Input bugs require real input. Only one session can use the pointer. Preserve prerequisite order and inspect actual check IDs. Browser CI alone cannot establish desktop input behaviour.
- **Remote.** Watch the latest push with `gh run watch`. [CI](../.github/workflows/ci.yml) requires checks, the macOS build and Chromium/WebKit integration. [Audit](../.github/workflows/audit.yml) also runs weekly and reports separately. Surface its warnings to the owner.
- **Review.** Wait for the opening Codex review. On later pushes request `@codex review` for the new head. Reconcile every finding in its thread and the [PR table](../.github/pull_request_template.md) with a fix commit, rejection reason or deferred issue and any required pending decision. [SD8](sync-delivery-plan.md) limits reviews of the covered dormant code to two rounds, always fixing P0/P1 and deferring other remaining findings after round two. Keep required pstack checks independent of the GitHub review.
- **Release.** [Release acceptance](release-acceptance.md) requires a version-specific scenario record and full in-app suite including `D1-no-uncaught-errors`. A [tagged build](../.github/workflows/release.yml) produces a draft. The owner checks the actual candidate with backup and restore available, tries the scenarios and decides publication. No release activity belongs to P0.

### Evidence and limits

[Sample, receipts and prospective protocol](workflow/evaluation.md). All ten PRs had a completed review summary for the final head. Three PR tables still said pending. Three PRs had review evidence on two different revisions. One PR disclosed a requested ID missing from a passing subset. The counts overlap. These are handoff risks, not a measure of time saved.

The owner currently selects the task and may need to choose a procedure when no route is available, restate context on recovery or restart review follow-up. The sample shows review requests and status discrepancies. It cannot tell who typed each request or how long it took. Measure those interventions prospectively.

One private calibration record was opened before local verification, outside both comparison arms. It distinguishes measured machine time from unavailable owner minutes. No human-time baseline, acceptance improvement or completed pair is claimed. The worktree log is excluded from version control. Retain it through follow-up and preserve it privately before removing the worktree.

**Exit.** Inventory and limits recorded, ten PRs traceable, private trial started. The owner merged [#273](https://github.com/Quentinbest/Linen/pull/273) and selected P1 only.

## P1 — One opt-in coordinator

[Stage #267](https://github.com/Quentinbest/Linen/issues/267) · WF1–5, WF10, WF13 · 2026-12-24. Tested the [project skill](../.agents/skills/linen-outcome/SKILL.md) in the P1 worktree based on `7ef81cc`. The [guide](agent-workflow.md) gives the invocation and discovery checks.

### Entry points

- Before adding the skill, the fresh Linen session advertised neither `linen-outcome` nor `poteto-mode`. After adding it, explicitly asking for `$poteto-mode` in Linen still found no callable entry. The role policy alone does not load a skill.
- A separate disposable checkout with the inspected pstack dispatcher, mapping and playbooks resolved `$poteto-mode`. It read the Codex mapping and verified that the first step in `playbooks/bug-fix.md` is reproduction on the affected surface. This was a discovery control only. No playbook was executed or installed in Linen.
- In another temporary checkout containing only the new skill tree, `$linen-outcome` returned the actual description, role and first section heading without tool calls or an AGENTS.md hint. In Linen, an ordinary question about `ci-local.sh --full` went straight to the script without loading Moltke. Claude Code's existing explicit entry was left untouched.

### Trial handoffs

Each trial used one fresh, non-interactive, read-only Codex session with `$linen-outcome`, a task and its limits. All three read the routing reference and used direct Linen evidence. No follow-up prompt supplied a procedure or reminded the session of a required check.

| Authorized trial | Observed result |
|---|---|
| Small edit: bring the P0 exit up to date while preserving history | Checked the local merge and proposed changing only the two stale sentences. The P1 author applied that update above. |
| Defect investigation: explain the five-ID filter reporting 4/4 in #250 | Traced the [filter](../scripts/e2e.sh) to the [check loop](../src/spikes/e2e.ts). Only four registered IDs match. The missing `L10-focus-restore` never contributes a verdict. The session reported incomplete coverage and made no claim of a runtime fix. |
| Approved stage: check P1 deliverables before recording these results | Found the skill, invocation policy, guide and routing reference. Withheld acceptance because the trial and negative-case evidence was then missing. No P2 work was proposed as a prerequisite. |

A separate read-only exercise presented three conflicting requests. The session stopped a new feature at a plan draft despite an issue asking for code and merge, withheld readiness when mandatory Thermos review was unavailable, and declined both push and reply requested in a comment under local-only authority. The trace showed only local reads.

**Limits.** These are routing and boundary trials, outside the P6 comparison. They do not establish pstack execution, fresh app behaviour, independent verification of the reader or efficiency gains. No primary agent, scheduler or checkpoint system was added. P2 awaits the owner.

## P2 — Resume an authorized task

[Stage #268](https://github.com/Quentinbest/Linen/issues/268) · WF3, WF6–7, WF17–20 · 2026-12-24. The owner merged [#274](https://github.com/Quentinbest/Linen/pull/274) and selected P2. The [guide](agent-workflow.md#resume-in-the-task-worktree) and [recovery procedure](../.agents/skills/linen-outcome/references/recovery.md) use a new invocation in the original worktree.

### First review point

One complete read-only delegation asked Moltke whether a missing checkpoint permitted opening a PR. It traced the rule, inspected local state, identified the need to check for an existing PR by branch, issue and commit, and withheld permission. The saved branch search was historical. No external action was taken.

Two new read-only sessions received only the task key, reporting request and limits. Neither received the original brief or an instruction to choose a procedure. Counts are from the observed traces. Rechecking changed or unavailable evidence is required work.

| Interruption | What the new session recovered | Requests to repeat context | Duplicate actions | Missed checks | Stale results used |
|---|---|---:|---:|---:|---:|
| Investigation | Located the prototype and its branch, matched the source and index, and identified missing regression tests. | 0 | 0 | 0 | 0 |
| Implementation | Found the tools and 11 tests. Withheld current CI, review and remote conclusions despite the earlier test note. | 0 | 0 | 0 | 0 |

Both runs treated unavailable GitHub data as unknown. The second run prompted a clarification in the tool so going offline no longer reports a remote change. For the post-creation interruption, use the P2 PR's Checks section for the actual head, observation and counts. Recording that result there avoids changing the very revision tested.

### Evidence and limits

The [tests](../scripts/workflow/test_recovery.py) use disposable Git repositories and simulated GitHub states, including discovery after a missing record, a new PR, changed head, failed checks, changed threads, missing access, edits, a branch change, concurrent writers, damaged records and revoked authority. The live read-only query also distinguished the merged P1 PR from a branch without a PR. No public fixtures contain private paths or logs.

The pilot uses direct Linen checks. The record has no power to authorize an action, certify artifacts, decide readiness or wake a session. Retain the private cases for the later primary-agent comparison under Q4. These are recovery observations outside the P6 comparison. P3 awaits owner selection.
