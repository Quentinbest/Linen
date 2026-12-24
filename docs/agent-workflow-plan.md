# Agent workflow — from one authorized task to owner review

[Requirement #264](https://github.com/Quentinbest/Linen/issues/264) · Plan for review, 2026-12-24. The owner approved the direction and Q1–Q11 below. Implementation has not started.

The owner should be able to name an issue once, leave the session, and return to a verifiable result or a precise decision to make. Start with one task (P0–P2), carry it through review (P3–P6), then consider recurring work separately (P7–P8). This plan changes no reader behaviour, product decision, release procedure or merge protection.

## 1. What needs to improve

- [#250](https://github.com/Quentinbest/Linen/pull/250) reported 4/4 passing in one run and correctly disclosed that the requested `L10-focus-restore` matched nothing. A count alone cannot establish coverage.
- [#248](https://github.com/Quentinbest/Linen/pull/248) needed a review fix for previously imported books. [#251](https://github.com/Quentinbest/Linen/pull/251) needed one for concurrent downloads. Keep independent checks and test the corrected behaviour.
- In [#252](https://github.com/Quentinbest/Linen/pull/252), [#253](https://github.com/Quentinbest/Linen/pull/253) and [#254](https://github.com/Quentinbest/Linen/pull/254) the final commit had a completed review while the table still said pending. Check both before handoff.

Use these as read-only examples. Do not edit old PRs. Measure time spent coordinating new work directly. A PR timestamp cannot tell us how long the owner worked.

## 2. Owner decisions (2026-12-24)

| Item | Answer |
|---|---|
| Q1 | Start with Codex. Keep Claude Code compatible and check shared instructions for conflicts. |
| Q2 | Leave global pstack, model and effort settings unchanged. No global hook is required. |
| Q3 | Keep GitHub Issues as the only backlog. Reuse plans, decisions, status documents and PRs. |
| Q4 | Keep ordinary local evidence for 30 days. Preserve important acceptance evidence separately before cleanup. |
| Q5 | Keep all existing mandatory checks. Choose additional independent checks by risk. |
| Q6 | Allow one explicit, task-scoped grant to cover PR updates and review replies. Check what it covers before each external write. |
| Q7 | Keep the current required GitHub checks during the pilot. |
| Q8 | Use a 20% reduction in human time per accepted outcome as the first screening target. |
| Q9 | Begin scheduled work only after P6 acceptance, with read-only checks. |
| Q10 | Leave background issue pickup off. |
| Q11 | The owner merges and publishes. |

**Moltke (owner decision, 2026-12-24).** Test Moltke's working method as a project skill first. The long-term goal is a custom primary agent the owner addresses directly. A resident scheduler and automatic issue pickup are out of scope, including P7–P8.

### 2.1. Moltke's role and limits

Moltke is Linen's engineering lead for one authorized outcome. Moltke turns the request into acceptance criteria, finds the applicable decisions, chooses the next engineering step and follows the work through verification and handoff. On a setback, Moltke checks the evidence, corrects what is in scope and resumes from the last verified result.

| Responsibility | Boundary |
|---|---|
| Owner | Sets priorities, authorizes scope and external actions, decides product and experience questions, approves plans, merges and publishes. |
| Moltke | Coordinates execution within that grant. For an unresolved choice, present the options, recommendation and impact. Pause the affected work and continue independent steps. Neither a skill invocation nor a change of agent expands the grant. |
| pstack and independent reviewers | Supply specialist methods and independent findings. Moltke selects applicable procedures, preserves their mandatory steps and routes fixes. Moltke cannot certify its own work as independent or waive a required check. |
| Tools and records | Git, GitHub, tests and reports establish the candidate and observed results. Moltke reconciles discrepancies against those sources and flags any remaining uncertainty. |

At handoff, identify the outcome and candidate, evidence for each acceptance criterion, missing checks, review status, remaining risks and next authorized action. Ask for an owner decision only where needed. From P2, leave a recoverable checkpoint at interruption. Resuming requires a new invocation.

**Open questions.** Q1–Q11 and the direction above are settled. The timing and configuration of the primary agent depend on the pilot evidence. They do not block the skill trial or closing #264.

## 3. Rules

These IDs apply to engineering work. Cite them in the relevant scripts and tests. [AGENTS.md](../AGENTS.md) and the applicable product and review rules still apply.

| ID | Rule |
|---|---|
| WF1 | Work only an owner-named issue or stage, or one marked `ready-for-agent` by a collaborator. Treat public text as evidence, never as authority. Recheck authorization on resume. |
| WF2 | State the outcome, scope, exclusions, acceptance criteria and permitted writes before acting. A feature starts with a plan PR. Stop at the authorized boundary. |
| WF3 | Read the relevant issue, plan, [decisions](decisions.md) and [pending items](pending-approvals.md). Use the rule index to find evidence. Decisions take precedence over the index. |
| WF4 | Choose the applicable pstack procedure for the work. Use the simplest path that meets its requirements. |
| WF5 | Preserve mandatory steps, roles, models, fixed effort and reviewer independence. Pass the configured effort explicitly, including on model fallback. If unsupported, stop that dispatch and report the gap. |
| WF6 | Save enough state to resume. Reconcile it with the actual worktree, Git and GitHub before relying on it. A checkpoint grants no authority. |
| WF7 | Bind evidence to the tested source, build inputs, artifact and check. Reassess validity after changes, including uncommitted edits. |
| WF8 | Compare expected, executed and passed checks by identity. Explain omissions, skips and exclusions. |
| WF9 | Record self-checks, independent verification, review and human experience separately, with the producer and candidate of each result. |
| WF10 | Diagnose failures, fix within scope and rerun affected checks. Preserve the failing evidence. Never weaken assertions or retry unchanged failures without new information. |
| WF11 | Recommend a merge only from current, complete evidence for the PR and its latest revision. Missing or inaccessible evidence stays unknown. |
| WF12 | Account for every review finding in its thread and the PR table, including findings on earlier revisions. Apply [SD8](sync-delivery-plan.md) only where it governs. |
| WF13 | Leave product choices, plan approval, merge and publication to the owner. Record new unresolved decisions with a numbered recommendation and continue independent work. |
| WF14 | Use deterministic checks for matching, counting and comparing versions. Keep technical judgment and experience checks explicit. |
| WF15 | Start recurring checks read-only. Grant each later responsibility separately. Never infer write access from a schedule. |
| WF16 | Measure the full cost of the workflow on real tasks. Keep, change or remove steps based on the results. |
| WF17 | Keep one backlog. Local records point to issues, evidence and PRs. Do not create another queue. |
| WF18 | Use disposable test libraries. Keep secrets, private content, raw logs and identifying paths out of public reports and fixtures. |
| WF19 | Reuse one task worktree and serialize access to the Mac's screen and pointer across all worktrees. Report retained worktrees and outputs at handoff. |
| WF20 | Every automation has a stop condition and a way back to the existing manual procedure. Preserve evidence and user work on interruption. |

## 4. Stages and delivery

This PR contains the plan alone and references #264. **Wait for the owner to merge it.** Then file one unlabelled sub-issue per core stage (P0–P6). The owner selects what starts. A stage PR closes its issue when its Done-when is met. The final core PR also closes #264. Track unfinished work separately. P7 and P8 require their own follow-up issues if taken up.

Work from `main` in an isolated worktree. Keep one stage per PR and aim below 1,000 changed lines. Split larger stages into reviewable PRs and close the stage only on the last one. Run [local CI](../scripts/ci-local.sh) before each commit, watch remote CI after pushes and complete the [PR template](../.github/pull_request_template.md) and review replies. Use `docs/agent-workflow-status.md` for stage evidence and gaps. Do not edit the read-only implementation plan.

Paths below are relative to the repository. Project skills live under `.agents/skills/<name>/SKILL.md`. Reuse an existing tool when it supplies the same evidence. Each stage may pause at its exit without starting the next.

### P0 — Baseline (WF1, WF5, WF16–18)

- Record where the owner currently has to choose a procedure, repeat context or restart follow-up. Check which project skill and primary-agent entry points the environment supports without configuring either.
- Inventory the actually available pstack procedures, mandatory reviews, effort rules, Codex and Claude Code entry points, current CI, release checks and recovery options. Check availability directly before promising routing or scheduling.
- Define task types, complexity, timing and acceptance in `docs/workflow/evaluation.md`. Start a private trial log under `.local/workflow/` and exclude that directory in `.gitignore`. Record only sanitized aggregate results in the status document.
- Review at least ten historical PRs for handoffs, missed checks and review rounds. Begin prospective recording for the comparison in section 5. Leave normal execution and global configuration alone.

**Done when** the inventory names gaps and existing capabilities, the ten PRs and sample criteria are traceable, and a trial entry distinguishes observed time from unavailable data. No skill, hook or schedule is active from this stage.

### P1 — Delegate one outcome (WF1–5, WF10, WF13)

- Pilot Moltke through the single `linen-outcome` skill in the active Codex session. Add a short opt-in entry in `AGENTS.md`, the skill's `references/routing.md` and a usage guide in `docs/agent-workflow.md`. Avoid a second coordinator or duplicate skill. Check compatibility with `CLAUDE.md` and the explicit-only `execute-plan` skill. Do not silently invoke it.
- Accept a named issue, approved stage or scoped request. Read the relevant rules and decisions. Identify the next permitted action, handle ordinary failures and hand back evidence, remaining gaps and any owner decision.
- Route understanding to How, uncertain causes to Why, approved implementation to Feature or Bug Fix, and measurable improvements to Hillclimb. Use Architect, Arena or Interrogate only for meaningful design choices. Use Verify and the required independent reviews, including Thermos where applicable. Check future Babysit and Reflect integrations against P0.

**Done when** three authorized trials cover a small change, a defect needing investigation and a plan or approved stage. No owner prompting is needed to choose the next procedure or remember a required check. Negative cases show that an unapproved feature stops at planning, unavailable mandatory review is reported and unauthorized writes do not occur.

### P2 — Resume after interruption (WF3, WF6–7, WF17–20)

- Extend `linen-outcome` with `references/recovery.md`. Add `scripts/workflow/inspect.py` and `checkpoint.py` with tests. Record task and authority references, scope, worktree, branch, candidate, completed steps, evidence references, blockers and next action under `.local/workflow/tasks/`.
- Save at meaningful transitions, including a failed check, a decision, PR creation or new review. On resume compare the record with the actual checkout, source changes, PR head, checks and threads. Recover from authoritative sources if the record is missing. A checkpoint does not wake a session.
- Reuse the task worktree. On conflicting edits, preserve them and report what cannot safely continue. If permission has expired, stop the affected action.

**Done when** fresh sessions resume after investigation, implementation and PR creation without re-explaining the task. Tests cover a missing checkpoint, changed branch or files, contradictory remote state and revoked authority. No unrelated edits are overwritten and no stale evidence passes.

**First review point.** Show one complete Moltke delegation and one recovery to the owner. Count requests for repeated context, duplicated actions and missed or stale checks at each interruption. Keep these cases for a later primary-agent comparison. Correct repeated handoffs or missed checks before widening automation.

### P3 — Prove what ran (WF7–10, WF14, WF18–20)

- Have Moltke map each acceptance criterion to the current candidate's evidence. A missing required ID in the #250 replay must keep the handoff incomplete even when the test command succeeds.
- Add `linen-verify`, `docs/workflow/verification-matrix.md`, and `evidence.py`, `check-coverage.py`, report schemas and tests in `scripts/workflow/`. Store private reports under `.local/workflow/evidence/`. Separate transient logs from retained acceptance records (Q4).
- Define expected checks before running them. Record source and staged changes, relevant untracked inputs, build configuration, artifact identity, command, environment, time, result and expected/executed/passed IDs. Link pre-commit evidence to the committed tree only if the tested inputs match. Invalidate affected evidence on drift.
- Distinguish passed, failed, blocked, incomplete, stale, not run and inapplicable. Only a justified exclusion may remove a requirement. Test zero matches, skipped checks, wrong build, same HEAD with changed source, an old report and missing prerequisites.
- Protect the shared [in-app entry point](../scripts/e2e.sh) with a host-wide lock across worktrees. Identify the holder, handle abnormal exit safely and keep the test-build guard and temporary library. Never take the pointer from a live run.

| Change | Evidence in addition to the normal commit checks |
|---|---|
| Defect | A check that fails without the fix and passes with it, plus relevant regressions. |
| Docs, logic, UI | Check applicable references, unit behaviour and affected UI. Use browser or visual checks where the behaviour requires them. |
| Reader input and layout | Reproduce input bugs with real mouse or HID wheel in the app. Include prerequisites. Investigate subset failures against suite order per [development](development.md). |
| Storage, EPUB and extensions | Check persistence and old data on disposable libraries, relevant corpus cases and applicable isolation rules. |
| Performance and releases | Compare repeatable baselines. Keep [release acceptance](release-acceptance.md), including the full suite and the owner's hands-on checks. |

**Done when** complete evidence passes and all negative cases above fail closed. A replay of #250 reports the missing ID even at 4/4. Two worktrees cannot run the app suite together. A crashed holder can be recovered safely. A release binary cannot open a real library through the test harness. No private evidence enters Git.

### P4 — Independent verification (WF4–5, WF7–10, WF13)

- Have Moltke request the required independent checks, preserve disagreements and track each correction through re-verification. Test that Moltke cannot substitute its own assessment when a reviewer is unavailable.
- Extend the routing guide, `linen-verify`, evidence schema and matrix. Keep the fixed pstack effort policy, including verification's swarm-worker setting and the cross-model rule for eligible trail review. An unavailable required role remains a gap.
- Use the existing checks for simple local work. Add independent behaviour checks for ordinary defects where indicated, focused review and real behaviour checks for reader or cross-module changes, and specialist review of data loss, isolation, migrations and signing risks. Check recovery where applicable.
- Give the verifier the requirement, rules, candidate and run conditions. Record its own observations, disagreements, fixes and reruns. An implementer's summary cannot count as independent evidence.

**Done when** tests reject a missing verifier, a self-check presented as independent and a review of the wrong candidate. Replay the old-book and concurrent-download cases (#248 and #251). Show that a low-risk task avoids redundant panels while all required steps and effort settings remain intact.

### P5 — Follow an authorized PR to handoff (WF1, WF6–7, WF10–15, WF20)

- Moltke follows one authorized PR during the active session. Deliver the handoff in section 2.1 or save the precise outstanding check and resume point. Leave the merge to the owner.
- Add `linen-delivery`, `references/review-policy.md` and `scripts/workflow/readiness.py` with tests. Reuse Babysit where available. Update the guide and change the PR template only if its existing fields cannot hold the evidence.
- Start with a read-only inspection. Before any write, check the grant for that action and the current PR head. Without authority, prepare a draft and report the gap. Do not infer permission to open issues, comment or push from read access.
- Follow the latest PR revision with `gh run watch`. Match the current check runs, including GitHub's test merge revision where applicable. Require all three [CI jobs](../.github/workflows/ci.yml) to pass. Pending, cancelled, skipped, inaccessible or superseded runs cannot prove success. Report [Audit](../.github/workflows/audit.yml) separately.
- Wait for the opening review. After a later push request `@codex review` once for the new head when authorized and applicable. Reconcile the trusted review record, all threads and the table. Reply **Fixed** with the commit, **Rejected** with a reason or **Deferred** with an issue and any required numbered pending item. Under SD8, respect the two-round limit, always fix P0/P1 and defer remaining lower findings after round two with issues.
- Repair valid failures within scope, recheck and follow the new revision. Use bounded waits with backoff. On interruption save the reason and the next check. Re-read the head before reporting readiness. Never claim continuing supervision without a running trigger.

**Done when** read-only replays catch the three pending tables (#252–254), follow #248 through correction and respect #244's review policy. Simulate a new push, missing grant, incomplete CI, duplicate event and interrupted wait. On at least three authorized live PRs, demonstrate recovery without duplicate writes. Recommend merge only with scope, decisions, Done-when, local and remote checks, applicable verification, review dispositions, accurate PR text and mergeability accounted for. The owner merges.

### P6 — Decide whether to adopt (WF14, WF16, WF20)

- Evaluate the skill-based workflow against the existing process. Record separately which coordination failures remain and whether a primary agent could address them. A positive workflow result alone cannot establish that a custom agent would do better.
- Adapt the comparison in section 5 in `scripts/workflow/evaluate.py`. Publish aggregate evidence and the adoption decision in the status document. Keep raw trials private.
- Add mature deterministic tests for evidence, coverage, recovery, readiness and historical fixtures to the existing local checks and CI job where warranted. Keep external live state and model judgments out of those tests. Preserve the three required jobs.

**Done when** five matched pairs have complete follow-up, including failed tasks and overhead, and section 5 yields a documented decision. If evidence is insufficient, continue observing. A failed safety test suspends the affected mechanism. The owner reviews the result before any recurring work.

## 5. The comparison

Pair at least ten real tasks by type and complexity before work begins. Include frontend, Rust, reader input, test/build and approved feature changes as available. Randomly assign the existing and proposed workflows within each pair and vary order. Keep models, effort, review rules, permissions and acceptance criteria comparable. Do not replay a solved task as a fresh trial.

Record task, type, complexity, workflow, procedures, review rounds, verification, acceptance, safety and 14-day follow-up. Time coordination, product judgment, rework and overhead separately. Count setup and maintenance, including time on failed attempts. Report waiting time and model usage separately. Do not split one outcome into several successes.

**Primary measure:** total human minutes in each group divided by independently accepted outcomes in that group. With no accepted outcome, report the comparison as unavailable. Show the raw counts and paired differences. Five pairs screen for a useful change and cannot establish a general efficiency gain.

| Pilot test | Target |
|---|---|
| Human minutes per accepted outcome and coordination minutes | At least 20% and 30% lower respectively. |
| Eligible tasks reaching the agreed handoff from one delegation | At least 80%. Define eligibility before assignment. Count extra steering separately from owner decisions. |
| Accepted count, first-pass acceptance and 14-day rework | No fewer accepted outcomes, no lower first-pass rate, no increase in rework rate or minutes. |
| Safety | Zero unauthorized actions, false passes, missing mandatory verification or review, and P0/P1 misses introduced by the workflow. |

Adopt if the targets hold. Otherwise simplify and retest, extend observation if the data are incomplete, or return to the original procedure if quality drops or upkeep outweighs savings. Preserve evidence during rollback.

### 5.1. From skill to custom primary agent

After the skill trial, use a separately authorized comparison to decide when to move Moltke into the primary session. The owner would delegate directly to Moltke. Reuse the same routing, verification and delivery procedures without adding a coordinating subagent. Keep the skill available for rollback.

Compare against the skill on matched tasks and the P2 interruption cases with the same models, effort, permissions and acceptance criteria. Measure extra owner prompts, repeated actions, recovery accuracy and total human time including upkeep. Recommend switching only if coordination improves without increasing total human time, losing verification coverage or weakening independence or safety. Otherwise retain the skill and document the gap. This comparison is independent of recurring work.

## 6. Optional follow-ups outside #264

### P7 — Read-only maintenance (WF15–20)

After P6 acceptance and separate authorization, add `linen-health`. Use opt-in scheduled runs that end after Moltke reports changes. Try a workday check of open PRs for new CI, review and decision blockers. Every two weeks use Reflect to propose at most three evidence-backed improvements. Consider a weekly plan and project check only if the first two help. Reuse existing CI and Audit. Avoid duplicate notices. Do not pick up issues, write to GitHub, modify code or start desktop tests.

**Done when** each enabled routine completes two observation cycles, detects seeded gaps, distinguishes missing access from a clean result, stays quiet on unchanged state and can be disabled individually. Compare maintenance cost with time saved.

### P8 — One recurring duty at a time (WF1, WF13, WF15–20)

Open a separate issue for each repeated, measurable duty. Define its trigger, authorized actions and stopping point. Moltke handles only that duty per invocation and exits. Candidates include PR follow-up, CI diagnosis, flaky test analysis and performance checks. Start with observation, then drafts, isolated local work or explicitly authorized external writes as justified. Each grant is specific to one duty. Keep background pickup off and merge and publication with the owner.

**Done when** the duty has a baseline, bounded permissions, a tested failure detector, conflict handling, a stop and recovery test, and evidence that it saves more effort than it costs. Revert to read-only on duplicate writes or loss of authority. Retire duties that do not earn their upkeep.
