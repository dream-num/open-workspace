---
name: admin-process-operations
description: Process operations (LLMOps) and the organization learning loop - inspecting which business processes slowed down and why, reading Process Maps and SLOs, finding which AI tasks cost most or are ready for a specialist model, proposing and diffing AI configuration releases, running isolated sandbox replays with budget preview, managing department rollouts with automatic guardrails or A/B tests, inspecting audited redacted traces, and managing trained specialist model assets. For an administrator's agent.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Process operations and the learning loop

Open Workspace {{version}}. Use this skill when an administrator asks which business processes got slower and why, which AI tasks cost the most, whether a task is ready for a specialist model, or wants to propose, replay, roll out, promote, or roll back an AI configuration release.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to paste API keys, encryption keys, or upload tokens into chat; refer to encrypted asset references only.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Wait for explicit administrator confirmation before running `capability:models.release.rollout`, `capability:models.release.promote`, `capability:models.release.rollback`, `capability:models.task.delete`, or `capability:models.asset.retire`.
3. **Say what you could not verify.** Report clearly if a cohort was suppressed by `setting:organization.privacy.minimumGroupSize` or if no live model connection ran during replay.
4. **Always respect privacy and minimum group size (Part L.6 / Part S.1).** Learning data and traces never evaluate individuals. Never attempt to filter captures or traces by person; every department breakdown suppresses groups below `setting:organization.privacy.minimumGroupSize` (default 10, hard floor 5).
5. **Require regional duty confirmation before enabling content capture.** Before calling `capability:models.learning.policy.set` with `contentCapture: true`, inform the administrator of EU works council / employee-representative consultation and Japan APPI notice duties, and pass `regionalDutiesConfirmed: true` only after they confirm.
6. **This skill opens nothing.** Every capability is checked against the caller's privileges (`models.trace.read` for audited traces; the release promotion privilege for `capability:models.release.promote`; `models.process.manage` for processes and tasks; `models.assets.manage` for trained specialist assets).

## Check first

- `capability:models.process.list` and `capability:models.process.get`: discovered and declared business processes in the catalog, their steps, AI task links, and SLO targets.
- `capability:models.process.standards.listImports`: previous OCEL 2.0, XES, and BPMN 2.0 process imports recorded for the organization.
- `capability:models.process.metrics` and `capability:models.process.map`: all six M.2 outcome measures (cycle time, first-pass yield, overdue share, cases per person per week, cost per case, satisfaction), SLO breaches, slowest bottleneck step, and AI task cost/quality participation (strictly respecting `setting:organization.privacy.minimumGroupSize`).
- `capability:models.task.list`, `capability:models.task.get`, and `capability:models.task.resolve`: task cards under declared uses, input/output shapes, specialist overrides, constraints (`privateOnly`, `costCeilingUsd`, `latencyCeilingMs`), and 4-level binding precedence.
- `capability:models.learning.readiness.list`: per-task confirmed samples, preference pairs, monthly spend, estimated specialist savings/quality, and `keep_fast_loop` vs `ready_to_train` recommendation.
- `capability:models.release.list`, `capability:models.release.get`, and `capability:models.release.diff`: AI configuration releases, their sandbox replays, active rollouts, and structural diffs.
- `capability:models.learning.proposals.list` and `capability:models.learning.consent.list`: pending fast-loop skill/flow proposals and recorded EU/APPI regional consent acknowledgments.
- `capability:models.asset.list`: registered, promoted, or retired organization-owned trained specialist model assets.

## Steps

1. **Discover, register, and measure processes** (Admin › Reporting › Processes):
   - Mine outbox and audit correlation chains with `capability:models.process.discover`, or declare a workflow explicitly with `capability:models.process.register`.
   - Record execution instances with `capability:models.process.instance.record` when importing or tracking process runs, and configure SLO thresholds with `capability:models.process.slo.set`.
   - Exchange process logs and diagrams at the workspace edges (zero model required): export de-identified OCEL 2.0 (JSON or SQLite), XES (IEEE 1849), or stated-partial BPMN 2.0 views with `capability:models.process.standards.export`, and import external OCEL 2.0, XES, or BPMN 2.0 files into the catalog with `capability:models.process.standards.import`.
   - Answer "which processes got slower, and why" by reading `capability:models.process.metrics` and `capability:models.process.map`, then (with `models.trace.read`) inspecting aggregate redacted call traces via `capability:models.trace.list` and `capability:models.trace.get`. Configure trace retention via `setting:models.traces.retentionDays`.
2. **Manage task cards and specialist readiness**:
   - Create or update a task card and its specialist override or constraints with `capability:models.task.upsert`, or remove an obsolete card with `capability:models.task.delete`.
   - Answer "which tasks cost most" and "is this task ready for a specialist" using `capability:models.learning.readiness.list`.
   - Scan for fast-loop skill or flow proposals with `capability:models.learning.proposals.scan` and review organization proposals with `capability:models.learning.proposals.decide`.
3. **Propose and sandbox-replay an AI configuration release** (Admin › Apps › AI models › Releases):
   - Snapshot current Part R roles, use/task overrides, skills, prompts, and policies with proposed changes via `capability:models.release.propose`.
   - Preview the replay budget first with `capability:models.release.replay` (`previewOnly: true`, checked against the dedicated `setting:models.budget.replay` cap), then execute the isolated sandbox replay (`previewOnly: false`). All side-effect capabilities are replaced by recording stubs (zero real mails, approvals, or writes), and regressions past tolerance fail the gate with exact failing case diffs.
4. **Roll out by department with guardrails, or run an advanced A/B test**:
   - After replay passes and the administrator confirms, start a department rollout or A/B experiment via `capability:models.release.rollout`.
   - Monitor live process and attention guardrails with `capability:models.release.guardrails.check` (which automatically rolls back in one step and sends a P0 alert to the initiating administrator on breach).
   - For A/B rollouts, record and check statistical significance with `capability:models.release.ab.evaluate`; never call a winner before the required minimum sample size per arm is reached.
   - Promote organization-wide with `capability:models.release.promote` once confirmed.
5. **Register and govern trained specialist model assets**:
   - Register an encrypted, sensitivity-labeled trained model with `capability:models.asset.register` (enforcing ADR 0019 commercial fine-tuning licenses such as Apache-2.0 or MIT).
   - Record its evaluation benchmark result with `capability:models.asset.evaluate` before promoting.
   - Promote with `capability:models.asset.promote` or authorize an audited export manifest with `capability:models.asset.export`.

## Outside the workspace

- **External fine-tuning jobs**: run outside Open Workspace using exported TRL/DPO packages and permissive commercial base weights (Apache-2.0 or MIT), served behind a private OpenAI-compatible endpoint before registering as a model connection and asset.
- **Regional legal compliance**: EU employee-representative / works council consultation and Japan APPI employee notices occur in the organization's legal and HR workflow before confirming `regionalDutiesConfirmed: true`.

## Verify

- `capability:models.release.get`: confirm the release moved to `replay_passed`, `rolling_out`, or `active` with `realSideEffectsExecuted: 0` on its sandbox replay.
- `capability:models.process.map`: verify the slowest bottleneck step and AI task participation reflect live traces and instances without breaching SLOs.
- `capability:models.task.resolve`: verify that the expected 4-level binding precedence (flow step -> task override -> use override -> Part R role) resolves the intended model and fallback.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `capability:models.release.replay` returns `passed: false` | Candidate regressed past admin tolerance on one or more processes; inspect `failingCases` and diffs before proposing a revised release. |
| `capability:models.release.rollout` refused with `precondition_failed` | Release has not passed sandbox replay yet; run `capability:models.release.replay` first. |
| `capability:models.release.ab.evaluate` returns `readyToCallWinner: false` | Minimum sample size per arm has not been reached; keep collecting observations before promoting. |
| `capability:models.trace.list` refused with `forbidden` | Caller lacks `models.trace.read` or attempted a forbidden per-person query (Part L.6). |
| `capability:models.process.metrics` returns `suppressed: true` | Cohort is below `setting:organization.privacy.minimumGroupSize` or complementarily suppressed (Part S.1); broaden the scope instead of inferring individuals. |
| `capability:models.asset.register` refused with `invalid_input` | Base model license violates ADR 0019 / Part L.7 (non-commercial or GPL/AGPL/LGPL); switch to an Apache-2.0 or MIT base model. |

## Undo

- `capability:models.release.rollback`: rolls back an active release or department/A/B rollout in one step and restores the parent release and Part R role bindings.
- `capability:models.asset.retire`: retires a trained specialist model asset so it can no longer be exported or bound.
- `capability:models.task.delete`: removes a task card override so calls fall back to their use or Part R role binding.
