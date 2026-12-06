---
name: admin-approvals
description: Manage organization and department approval templates, immutable template versions, DoA approval chains, read-only smart-table reporting sync, and BP21 retention sweeps for Open Workspace Approvals.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Administering Approvals

Use this runbook when setting up or maintaining approval templates, conditional and Delegation of Authority (DoA) approval chains, per-department route overrides, read-only reporting smart tables, or retention sweeps in `modules/approvals`.

## Rules

- **Never ask for a secret, and never repeat one.**
- **Ask before anything that changes how people sign in, or deletes, restores or moves data.**
- **Say what you could not verify.**
- Never approve or decline an approval request on a person's behalf unless they have explicitly granted a template-scoped AX1 delegation.
- Keep operational approval records strictly inside `modules/approvals` (never move source-of-truth records into shared smart tables, which do not enforce per-record read hiding).

## Check first

1. Inspect starter templates with `capability:approvals.template.starters` and existing templates with `capability:approvals.template.list` (`includeAll: true`).
2. Read any template and its immutable version history with `capability:approvals.template.get`.
3. Confirm whether the administrator holds organization-wide or department-scoped `approvals.templates.manage` privileges before editing org-wide templates versus department-scoped templates (`scopeDepartmentId`).

## Steps

1. Create a new template with `capability:approvals.template.create` (defining `formSchema`, `chainSpec`, `specialCases`, optional `departmentOverrides`, `submitterAudience`, and `scopeDepartmentId` for department administrators).
2. Update an existing template's form fields, nested conditional branches, DoA `until_approval_limit` chain rules, or special-case defaults with `capability:approvals.template.update`.
3. Publish a new immutable version with `capability:approvals.template.publish` so new submissions use `v+1` while in-flight requests finish safely on the version they started with.
4. Bind and sync submissions to an administrator-owned Univer Bases smart table with `capability:approvals.reporting.sync` (records are automatically locked read-only via Bases record permissions).
5. Archive retired templates without deleting historical requests using `capability:approvals.template.archive`.
6. Preview or run a BP21 retention expiry sweep with `capability:approvals.retention.sweep` (`dryRun: true` first; ask the administrator before deleting data, and verify active legal holds and keep rules preserve protected records).
7. Manually trigger or verify the approval SLA timeout reminder and escalation sweep with `capability:approvals.timeouts.sweep` (in addition to the automatic background sweep).

## Outside the workspace

Approval events (`approvals.request.*` and `approvals.template.published`) can be delivered to external ERP or finance systems via workspace webhook subscriptions (`workspace.subscription.*`), signed with Standard Webhooks. External systems remain outside Open Workspace's retention boundary once delivered.

## Verify

1. Run `capability:approvals.request.preview` with representative draft form values to confirm the resolved approvers, DoA authority limit stops, department overrides, and away delegates before submitters use the template.
2. Confirm `capability:approvals.template.get` reports the expected `activeVersion` and `status: "published"`.
3. If reporting sync is configured, confirm `readOnlyLocked: true` in the response of `capability:approvals.reporting.sync`.

## When it fails

- If `capability:approvals.template.create` or `capability:approvals.template.update` returns `403 forbidden`, confirm the caller holds `approvals.templates.manage` covering the target `scopeDepartmentId` (department admins cannot modify org-wide templates with `scopeDepartmentId: null`).
- If route preview reports `stop_with_reason` blocking errors, check that submitters have managers assigned or organization role holders configured for their department (or change `specialCases.noApproverFound` to `escalate_department_tree` or `route_to_template_admins`).
- If `capability:approvals.reporting.sync` fails, verify the caller owns or holds edit access to the target smart table (`baseFileId`).

## Undo

- To stop new submissions under a bad template version immediately, archive it with `capability:approvals.template.archive` or publish a corrected version with `capability:approvals.template.update` and `capability:approvals.template.publish` (all prior immutable versions remain intact in version history).
- Completed retention deletions via `capability:approvals.retention.sweep` (`dryRun: false`) cannot be undone; always run with `dryRun: true` first.
