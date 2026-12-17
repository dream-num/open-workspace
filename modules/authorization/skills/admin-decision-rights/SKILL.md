---
name: admin-decision-rights
description: Configuring workspace decision rights in unified authorization - defining who decides, who is consulted and who is informed per decision type and scope, setting agentDecision policy (not_allowed, with_review, or privileged bounded without_review), testing who decides including out-of-office delegates, and exporting or importing rules as CSV.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Decision rights in unified authorization

Open Workspace {{version}}. Use this when an organization or department administrator sets up or audits who may decide each type of decision across departments, monetary thresholds, sensitivity labels, reversibility, and custom fields, and whether agents acting under a person's delegation may propose decisions for review or decide automatically within strict bounds.

Decision rights live inside the single authorization service and generalize organization-role approval limits. Everything here works deterministically with no AI model configured.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to paste tokens or credentials into this conversation.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Also ask before widening who may decide or enabling `without_review`, which requires an organization-wide privileged administrator plus explicit `maxAmount` or `fieldBounds`, a positive `dailyCap`, and a reopen window; department administrators stay strictly inside their assigned department and cannot enable `without_review`.
3. **Say what you could not verify.** Name any rule or delegation you did not test directly.
4. **Read, then change.** Inspect the current matrix before upserting, importing, or deleting rules.
5. **This skill opens nothing.** Every capability is checked for the caller; when `setting:workspace.mcpAdministration` is off, guide the administrator in Admin › Directory › Decision rights.

## Check first

- `capability:authorization.decisionRights.list`: lists the workspace decision-rights rules visible to the caller (all rules for organization-wide administrators; only in-scope department rules for department administrators).
- `capability:authorization.decisionRights.get`: reads one decision-rights rule by id, including its conditions, decider/consulted/informed subjects, and `agentDecision` mode.
- `capability:projects.rights.whoDecides`: evaluates a draft decision or question against live rules, organization-role approval limits, and active out-of-office delegates, answering who decides and whether the caller may decide themselves.
- `capability:authorization.project.policy.get`: reads who may initiate Decision Goals in this organization (`everyone` or `scoped` to selected groups, departments, and individual users).

## Steps

1. **Review existing rules.** Call `capability:authorization.decisionRights.list` filtered by `decisionTypeId` or `departmentId` so new rules compose cleanly by priority.
2. **Create or update a rule.** Call `capability:authorization.decisionRights.upsert` with `decisionTypeId`, optional `departmentId` and `condition` (`minAmount`, `maxAmount`, `currency`, `sensitivityLabelIds`, `reversibilities`, `fieldMatchers`), `deciders`, `consulted`, `informed`, and `agentDecision` (`not_allowed` by default; `with_review` creates a pending change for human confirmation; `without_review` requires an organization-wide privileged administrator and explicit `agentWithoutReviewLimits`).
3. **Export or bulk-import rules as CSV.** Call `capability:authorization.decisionRights.exportCsv` to export visible rules as formula-neutralized CSV. Before bulk changes, run `capability:authorization.decisionRights.importCsv` with `dryRun: true` to inspect row-level validation and department scope errors, then run again with `dryRun: false` after confirmation.
4. **Remove an obsolete rule.** Ask first, then call `capability:authorization.decisionRights.delete` with the rule `id`.
5. **Configure Decision Goal initiation policy.** Call `capability:authorization.project.policy.get` to read the current `mode` (`everyone` or `scoped`) and `version`, confirm the intended eligibility list with the administrator, and call `capability:authorization.project.policy.set` with `mode`, optional `groupIds`, `departmentIds`, `userIds`, and `expectedVersion`.

## Outside the workspace

- No outside service, DNS entry, or AI model connection is required.

## Verify

- Call `capability:projects.rights.whoDecides` with representative values (below and above thresholds, different departments, and an out-of-office decider) and confirm the resolved deciders, `agentDecision` mode, and plain-English explanation match intent.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `forbidden` on org-wide rule or another department | The caller is a department-scoped administrator; specify a department within their scope or escalate to an organization administrator |
| `forbidden` on `without_review` | Only an organization-wide privileged administrator may enable `without_review` |
| `invalid_input` on `without_review` | Supply explicit `agentWithoutReviewLimits` with a positive integer `dailyCap` and either `maxAmount` or non-empty `fieldBounds` |
| `conflict` on update | Pass the latest `expectedVersion` returned by `capability:authorization.decisionRights.get` |

## Undo

- Restore previous rules by importing a previously exported CSV snapshot via `capability:authorization.decisionRights.importCsv`, or delete a newly added rule via `capability:authorization.decisionRights.delete`.
