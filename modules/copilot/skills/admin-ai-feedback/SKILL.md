---
name: admin-ai-feedback
description: Managing AI output feedback requests, aggregate feedback statistics under S.1 minimum group size privacy rules, and evaluation candidate cases for M.4 sandbox replay non-regression. For administrators and their agents; read before operating AI feedback governance or investigating AI output quality spikes.
metadata:
  version: "{{version}}"
  audience: administrators
---

# AI output feedback governance

Open Workspace {{version}}. Use this runbook when an administrator reviews aggregate AI output quality, launches or stops a scoped Level 3 feedback request, triages weekly feedback spikes, or promotes reported bad outputs into M.4 sandbox replay evaluation cases.

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask an administrator or user to paste credentials, API keys, or tokens while reviewing AI feedback.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Confirm scope, target audience, and end date with the administrator before starting a targeted feedback request (`capability:copilot.feedbackRequest.create`) or promoting a release (`capability:models.release.promote`).
3. **Say what you could not verify.** State clearly if aggregate figures were suppressed under S.1 minimum group size or if content snapshots were unavailable because BP54 content capture is off.
4. **Knowledge before models.** When feedback cites `out_of_date` or `missing_sources`, inspect open Part U knowledge conflicts (`capability:knowledge.conflict.list`) before tuning prompts, skills, or models.
5. **Never evaluate individuals.** Feedback statistics are strictly aggregate-only, respect `setting:organization.privacy.minimumGroupSize` (default 10, hard floor 5) with complementary suppression, and expose no per-person admin queries.
6. **Respect model configuration gating.** Feedback capabilities are unavailable (`not_configured`) until an organization has configured an AI model and enabled at least one AI feature or role binding.

## Check first

- `capability:copilot.feedback.stats`: inspect aggregate Good/Bad/Problem counts, bad rates, and top structured reasons by task, release, skill, department, and feedback request (suppressed when cohort headcount is below the minimum group size).
- `capability:copilot.feedbackRequest.list`: inspect active, stopped, and ended Level 3 feedback requests and their end dates.
- `capability:copilot.feedback.candidates.list`: review `Bad` ratings accompanied by notes that have been offered as evaluation candidate cases (identity-free; output text shown only when BP54 content capture is enabled).
- `capability:knowledge.conflict.list`: check open bitemporal knowledge conflicts when `out_of_date` or `missing_sources` feedback increases.

## Steps

1. **Inspect quality rates and spikes**: call `capability:copilot.feedback.stats` (optionally scoped by `taskId`, `skillId`, `releaseId`, `departmentId`, or `requestId`). Check `mainReasons` first; if `out_of_date` or `missing_sources` leads, resolve stale sources via `capability:knowledge.conflict.list` before proposing model or prompt changes.
2. **Promote bad-output reports into M.4 non-regression tests**: list candidates via `capability:copilot.feedback.candidates.list`, then accept verified failure modes with `capability:copilot.feedback.candidates.decide` (`decision: "accept"`, optional `expectedGuidance`) or dismiss noise (`decision: "dismiss"`). Accepted cases automatically gate `capability:models.release.replay`.
3. **Run a targeted, time-boxed Level 3 feedback request**: call `capability:copilot.feedbackRequest.create` naming `askerLabel`, `targetKind` (`feature`, `task`, `skill`, or `release_rollout`), `targetId`, `targetLabel`, `targetDepartments` or `targetGroups`, `endsAt`, and `maxPerPerson`. Inspect a specific request anytime with `capability:copilot.feedbackRequest.get`. Platform hard limits enforce at most 1 prompt per person per day, live Calendar free/busy gating, and individual opt-out.
4. **Stop a feedback request early if enough signal is gathered**: call `capability:copilot.feedbackRequest.stop` with the request `id`.
5. **Close the loop on release promotion**: when promoting a fixing release via `capability:models.release.promote`, include `resolvedFeedback` with a brief aggregate summary so affected reporters receive a single privacy-safe resolution notice.

## Outside the workspace

- Coordinate with department leads or works councils before enabling BP54 content capture (`capability:models.learning.policy.set`) if full output snapshots are needed alongside feedback notes.
- Update authoritative source documents in Drive or connected knowledge sources whenever `out_of_date` feedback identifies stale business policies.

## Verify

- Call `capability:copilot.feedbackRequest.get` after creating or stopping a request to confirm its `status`, target cohort, and `endsAt`.
- Call `capability:copilot.feedback.candidates.list` with `state: "accepted"` to confirm accepted evaluation cases are active before running `capability:models.release.replay`.
- Call `capability:copilot.feedback.stats` after a release rollout or promotion to confirm the task or skill bad rate returned to baseline.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `not_configured` | No AI model is configured for this organization. Configure a model connection and enable an AI feature or role binding first. |
| `suppressed: true` in `capability:copilot.feedback.stats` | The filtered department or cohort is smaller than `setting:organization.privacy.minimumGroupSize` (or suppressed by complementary suppression to protect a small subgroup). Widen the scope rather than lowering privacy protections. |
| `forbidden` | The caller lacks the `models.learning.manage` privilege. Assign a role carrying `models.learning.manage` before managing feedback requests or candidates. |

## Undo

- Stop an unintended feedback request immediately via `capability:copilot.feedbackRequest.stop`.
- Dismiss an evaluation candidate case via `capability:copilot.feedback.candidates.decide` with `decision: "dismiss"`.
