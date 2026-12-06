---
name: admin-org-roles
description: Administering functional organization roles (such as Finance partner, HR partner, Legal, Purchasing), optional DoA approval limits, department-level role holders with nearest-ancestor inheritance, Separation of Duties (SoD) conflict rules, and CSV imports. For an administrator's agent; read it before managing organization roles or SoD policies.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Functional organization roles and separation of duties

Open Workspace {{version}}. Use this when an administrator creates or maintains named functional organization roles (`Finance partner`, `HR partner`, `Legal`, `Purchasing`), configures optional monetary Delegation of Authority (DoA) approval limits, assigns department-level or organization-root role holders with Workday-style inheritance (`department_only` vs `department_and_below`), tests resolution for a department, defines Separation of Duties (SoD) conflict pairs, or imports role holders by CSV. Organization roles are managed in Admin › Directory › Organization roles and can be used as subjects (`organization.role`) in Drive sharing, published data nodes, and approval chains.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Deleting an organization role removes its holder assignments and revokes resource grants tied to that role; adding or changing holders or SoD rules alters who receives shared files, data nodes and approvals. Confirm the exact role, holder, department scope or conflict pair before applying changes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, or an approval outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Preview CSV imports first.** Always run `capability:organization.role.import.csv` with `dryRun: true` and show every planned assignment and SoD error before running with `dryRun: false`.

## Check first

- `capability:organization.role.list`: inspect all functional organization roles in the organization, their optional DoA approval limits and active holder counts.
- `capability:organization.role.get`: inspect a single organization role definition and version by `id`.
- `capability:organization.role.holder.list`: inspect assigned department and root holders (optionally filtered by `roleId`, `departmentId` or `userId`).
- `capability:organization.role.resolve`: verify which active holders and approval limit resolve for a `(roleId, departmentId)` or `(roleId, userId)` using direct -> nearest `department_and_below` ancestor -> root default fallback.
- `capability:organization.role.conflict.list`: inspect all configured Separation of Duties (SoD) conflict pairs before assigning holders.

## Steps

1. **Create or update an organization role:** call `capability:organization.role.create` with a unique `name`, optional `description`, optional `approvalLimit` (`{ amount, currency }`) and optional `attributes`; update later with `capability:organization.role.update` passing `expectedVersion`.
2. **Delete an organization role:** confirm impact with the administrator, then call `capability:organization.role.delete` with `id`.
3. **Assign or remove department holders:** call `capability:organization.role.holder.assign` with `roleId`, `userId`, `departmentId` (`null` for organization root default), and `scope` (`department_only` or `department_and_below`); remove an assignment with `capability:organization.role.holder.remove`. Active non-guest members only; multiple people may share a role in one department.
4. **Manage Separation of Duties (SoD) rules:** call `capability:organization.role.conflict.add` with `roleAId`, `roleBId` and optional `reason` to prohibit any single person from holding both roles effectively in the same department (or root). Remove a conflict rule with `capability:organization.role.conflict.remove`.
5. **Bulk import holders via CSV:** call `capability:organization.role.import.csv` with `dryRun: true` first to preview assignments and check SoD conflicts across existing holders and batch rows, then confirm and re-run with `dryRun: false`.

## Outside the workspace

Nothing. Organization roles, holders, inheritance resolution and Separation of Duties enforcement run inside the workspace server. External HR role synchronization (such as Workday) is not yet enabled; use CSV import (`capability:organization.role.import.csv` or `capability:organization.member.import.csv` with the `organization_roles` column).

## Verify

- Call `capability:organization.role.resolve` for target sub-departments and unrelated departments to confirm direct, inherited (`department_and_below`), and root-default resolution.
- Call `capability:organization.role.holder.list` and `capability:organization.role.conflict.list` to verify active holders and SoD rules.
- Call `capability:admin.audit.list` with `kind: "organization.role."` to confirm the audit trail recorded every role, holder and conflict change.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Separation of duties conflict (`conflict`) | The person already holds (directly, by inheritance or at root) a conflicting role effective in the same department, or an existing holder violates the proposed conflict pair; reassign one of the holders first |
| Duplicate role name (`conflict`) | Another organization role in this workspace already uses that name (case-insensitive) |
| Guest or suspended member refused (`forbidden`) | Functional organization roles may only be held by active non-guest members |
| Version mismatch (`conflict`) | Reload the role via `capability:organization.role.get` and retry `capability:organization.role.update` with the latest `version` |
| CSV row error | Inspect per-row `error` messages returned by `capability:organization.role.import.csv`, fix unknown roles/departments or SoD overlaps, and re-preview |

## Undo

- **Role update:** call `capability:organization.role.update` with the previous name, description, approval limit and attributes.
- **Holder assignment:** call `capability:organization.role.holder.remove` with the returned assignment `id`.
- **Conflict rule added:** call `capability:organization.role.conflict.remove` with the returned conflict `id`.
