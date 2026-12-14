---
name: admin-decision-types
description: Administering organization decision types, seeding the 11 starter templates, inspecting S.1-protected decision value measures, and managing decision or project legal holds and retention checks in Admin Decisions. For an administrator's agent; read it before creating, updating, deleting, or seeding decision types or placing and releasing legal holds.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Decision types, value measures, and legal holds

Open Workspace {{version}}. Use this when an administrator configures decision types in **Admin › Apps › Decisions**, seeds the 11 standard starter types (`purchase`, `expense_exception`, `customer_discount`, `hiring`, `contract_signature`, `project_go_no_go`, `policy_exception`, `supplier_selection`, `incident_response`, `ai_release_promotion`, `aiops_plan`), reviews S.1-suppressed aggregate value measures in **Admin › Reporting › Decisions**, or manages BP21-integrated legal holds covering decisions, rationale, evidence, and pinned material versions.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, token, key, or client secret into this conversation, and never pass one to a capability.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Confirm before deleting a decision type or releasing an active legal hold, because releasing a hold allows retention expiry rules to resume governing covered decisions and pinned materials.
3. **Say what you could not verify.** If a check could not be run, a BP56 form or BP55 approval template ID was not verified, or a cohort is suppressed under S.1 minimum group size, state that clearly.
4. **Never score, rank, or compare individuals.** Decision measures aggregate strictly by decision type, department, and process under S.1 minimum group size and complementary suppression. Never ask for or infer per-person rankings.
5. **Respect administrator scope.** Always inspect the caller's effective standing via `capability:admin.me` first so you only attempt operations permitted by `admin.decisions.manage` or `admin.reports.read`.

## Check first

- `capability:admin.me`: verify the caller holds `admin.decisions.manage` (for types and legal holds) or `admin.reports.read` (for Reporting › Decisions).
- `capability:decisions.type.list`: inspect currently configured decision types, required materials, rationale rules, review periods, retention rules, and outcome steps.
- `capability:decisions.governance.hold.list`: inspect active and released legal holds and their pinned material versions.
- `capability:decisions.measures.summary`: inspect aggregate S.1-protected decision value measures by type, department, and process.

## Steps

1. **Seed starter decision types:** call `capability:decisions.type.seedStarters` with optional `locale` (`en-US` or `zh-CN`) to provision the 11 standard translated decision types idempotently without needing an AI model.
2. **Create or update a decision type:** confirm slug, name, description, examples, required materials, optional BP56 `formTemplateId`, `briefTemplate`, `rationaleRequired`, `reviewPeriodDays`, `defaultSensitivityLabelId`, `retentionRuleId`, `executionTargetKind` (`none`, `flow`, `approval_template`, or `task_list`), `executionTargetId`, and ordered `outcomeSteps`, then call `capability:decisions.type.upsert`.
3. **Delete a decision type:** confirm with the administrator, then call `capability:decisions.type.delete` with `id` (historical decisions referencing the type remain intact).
4. **Place or release a legal hold:** remind the administrator that held decisions, rationale, evidence, and pinned material versions are preserved for litigation discovery past retention expiry. Call `capability:decisions.governance.hold.place` with `decisionId` or `projectId` and a documented `reason`. To release after legal clearance and confirmation, call `capability:decisions.governance.hold.release` with `holdRecordId`.
5. **Check retention protection:** call `capability:decisions.governance.retention.check` with `decisionId` (and optional `materialResourceId`, `materialRevision`, and `asOf`) to verify whether an active hold or retention rule blocks policy deletion.
6. **Configure manager read-only team visibility:** inspect `setting:decisions.managerVisibility` via `capability:admin.setting.list` and toggle via `capability:admin.setting.change` to control whether org-chart managers may view direct and indirect reports' Decision Goals and linked decisions in read-only mode (underlying Drive files and approvals always enforce live caller rights).
7. **Review aggregate decision measures:** call `capability:decisions.measures.summary` filtered only by `decisionTypeId`, `departmentId`, `processId`, or date range (`from`, `to`). Report suppressed cohorts plainly without attempting to difference totals.

## Outside the workspace

Nothing. Decision type definitions, reviews, value measures, and BP21 legal hold records live inside the workspace database and work with zero AI model configured.

## Verify

- Call `capability:decisions.type.get` or `capability:decisions.type.list` to verify updated rationale requirements, review periods, and outcome steps.
- Call `capability:decisions.governance.retention.check` after placing or releasing a hold to confirm `allowed` and `protectedScopes`.
- Call `capability:decisions.measures.summary` to confirm aggregate metrics and S.1 suppression status.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Privilege refused (`forbidden`) | Caller lacks `admin.decisions.manage` (or `admin.reports.read` for measures); check `capability:admin.me` |
| Duplicate slug (`conflict`) | Another decision type already uses that slug; choose a unique lowercase slug or pass the existing type `id` |
| Hold missing target (`invalid_input`) | Provide either `decisionId` or `projectId` along with a non-empty `reason` |
| Suppressed figures (`suppressed: true`) | Cohort headcount is below `setting:organization.privacy.minimumGroupSize` or protected by complementary suppression; never try to back-calculate suppressed numbers |

## Undo

- **Type change:** call `capability:decisions.type.upsert` with the previous field values (or disable via `enabled: false`).
- **Deleted starter type:** call `capability:decisions.type.seedStarters` to restore missing starter templates.
- **Placed legal hold:** call `capability:decisions.governance.hold.release` with `holdRecordId` once confirmed.
- **Released legal hold:** call `capability:decisions.governance.hold.place` again for the same `decisionId` or `projectId` with the legal reason.
