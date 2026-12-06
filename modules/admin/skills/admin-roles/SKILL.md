---
name: admin-roles
description: Administering workspace administrative privileges, prebuilt and custom administrator roles, and scoped role assignments over the organization or specific departments. For an administrator's agent; read it before creating custom admin roles or assigning or revoking admin roles.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Administrator roles and privileges

Open Workspace {{version}}. Use this when an administrator inspects the declared privilege catalog, reviews the eight read-only prebuilt administrator roles (`Super administrator`, `User management`, `Groups`, `Help desk`, `Security`, `Services`, `Audit reader`, `Department administrator`), creates or edits custom administrator roles, or assigns and revokes role assignments scoped either organization-wide or to specific departments. Admin roles are managed in Admin › Directory › Admin roles.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Granting, modifying or revoking administrator roles changes who can govern the organization: state the role, assignee, privileges and scope and wait for a yes before making changes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, or an approval outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Enforce least privilege.** Nobody may author a custom role containing a privilege they do not hold, nor assign a privilege or department scope wider than their own. Every create, update, delete, assign and revoke is recorded in the audit log, and revocations take effect immediately (within 5 seconds across all nodes).

## Check first

- `capability:admin.privileges.list`: inspect every declared administrative privilege grouped by module, including its acts, resource kinds, governed setting prefixes and whether it is `departmentScopable`.
- `capability:admin.role.list`: inspect all eight read-only prebuilt roles and existing organization custom roles.
- `capability:admin.role.get`: inspect a single prebuilt or custom role definition by `id`.
- `capability:admin.role.assignment.list`: inspect active role assignments (pass `mine: true` to view the caller's own active assignments, or filter by `roleId`, `principalId` or `departmentId`).
- `capability:admin.me`: inspect the caller's own effective administrative standing (roles, privileges, organization-wide vs department scopes).
- `capability:admin.whoCan`: inspect every active person holding a given declared privilege across the organization or over a specific `departmentId`.

## Steps

1. **Create a custom admin role:** select declared privilege IDs from `capability:admin.privileges.list`, confirm the list with the administrator, then call `capability:admin.role.create` with `name`, optional `description`, and `privileges`.
2. **Update a custom admin role:** read the current version with `capability:admin.role.get`, confirm changes, then call `capability:admin.role.update` with `id`, changed fields (`name`, `description`, `privileges`) and `expectedVersion`. Prebuilt roles cannot be modified.
3. **Delete a custom admin role:** confirm that revoking its active assignments is intended, then call `capability:admin.role.delete` with `id`. Prebuilt roles cannot be deleted.
4. **Assign an admin role:** confirm assignee (`principalKind`: `user` or `group`, `principalId`), `roleId`, `scopeKind` (`organization` or `department`), and department targets (`scopes: [{ departmentId, includeDescendants }]` when department-scoped), then call `capability:admin.role.assignment.assign`.
5. **Revoke an admin role assignment:** call `capability:admin.role.assignment.revoke` with `id`. The revocation takes effect immediately across the workspace.

## Outside the workspace

Nothing. Privilege declarations, custom roles and role assignments are stored and enforced inside the workspace server.

## Verify

- Call `capability:admin.role.list` or `capability:admin.role.get` to confirm the custom role's privilege set, `departmentScopable` flag and version.
- Call `capability:admin.role.assignment.list` to verify the active assignment or confirm its removal.
- Call `capability:admin.audit.list` with `kind: "admin.role."` to verify the audit trail recorded the change.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Prebuilt role refused (`forbidden`) | Prebuilt roles are immutable read-only definitions; create a custom role instead |
| Privilege or scope ceiling refused (`forbidden`) | The caller attempted to include or grant a privilege or department scope they do not hold themselves |
| Organization-only privilege in department scope (`invalid_input`) | One or more privileges on the role have `departmentScopable: false`; assign organization-wide or remove org-only privileges from the custom role |
| Guest or suspended assignee refused (`forbidden` / `conflict`) | Only active non-guest members and organization groups may hold administrator roles |
| Version mismatch (`conflict`) | Reload the role or assignment and reapply the change with the current `version` |

## Undo

- **Custom role edit:** call `capability:admin.role.update` with the previous name, description and privileges.
- **Role assignment:** call `capability:admin.role.assignment.revoke` with the assignment `id` to remove access immediately.
- **Role revocation:** call `capability:admin.role.assignment.assign` again with the previous role, principal and scope.
