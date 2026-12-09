---
name: admin-departments
description: Administering an organization's department tree, department heads, primary and secondary member department assignments, member profile fields (title, manager, employee id, cost center), and the tree depth limit. For an administrator's agent; read it before creating, updating, moving or archiving departments or reassigning members.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Departments and member profiles

Open Workspace {{version}}. Use this when an administrator organizes members into a rooted department tree inside one organization, designates department heads, assigns each member a primary department and optional secondary departments, or updates a member's job title, manager, employee identifier or cost center. Departments are managed in Admin › Directory › Departments. Policy and delegated administration follow a member's primary department alone; secondary departments count for directory browsing and department groups.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Moving a department subtree, reassigning a member's primary department, or archiving a department changes organizational structure and policies: state what will change and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, or an HR record outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Inspect the current tree and setting versions first (`capability:organization.department.list`, `capability:admin.setting.list` for `setting:organization.departmentDepthLimit`).

## Check first

- `capability:organization.department.list`: read the active (or archived) department tree, each node's ancestor path, Google-style display path, heads and direct member count.
- `capability:organization.department.get`: inspect one department by `id`.
- `capability:organization.department.members`: inspect members of a department (`includeDescendants` defaults to `true`; pass `false` for direct members only).
- `capability:organization.member.list`: read organization members, their current primary/secondary departments, title, manager, employee id and cost center.
- `capability:admin.setting.list` with scope `organization`, `department` or `group`: check `setting:organization.departmentDepthLimit` (defaults to 15), `setting:organization.directoryVisibility`, and `setting:organization.directoryVisibleDepartments`.
- `capability:organization.adminscope.list`: inspect delegated department administrator scopes.
- `capability:organization.orgchart.get`: inspect a person's reporting chain, peers, direct reports and department heads under directory visibility rules.
- `capability:organization.directory.export`: export visible members as OWASP-safe CSV.

## Steps

1. **Adjust the tree depth limit if needed:** change `setting:organization.departmentDepthLimit` with `capability:admin.setting.change` using the version read from `capability:admin.setting.list` (between 1 and 50).
2. **Create a department:** call `capability:organization.department.create` with `name`, optional `parentId` (`null` for top-level), optional unique `code`, optional `sortOrder`, and optional ordered `headIds`.
3. **Rename, re-code, reorder or update heads:** call `capability:organization.department.update` with `id` and the changed fields (`name`, `code`, `sortOrder`, `headIds`, optional `expectedVersion`).
4. **Move a department subtree:** confirm the destination with the administrator, then call `capability:organization.department.move` with `id` and the new `parentId` (`null` for top-level). The server rewrites ancestor paths atomically for the entire subtree while refusing cycles, sibling name collisions and depth-limit violations.
5. **Archive an empty department:** confirm first that no members or active sub-departments remain, then call `capability:organization.department.archive` with `id`. Permanent deletion is not offered so audit and reporting history stays intact.
6. **Assign a member's departments:** call `capability:organization.member.departments.set` with `userId`, `primaryDepartmentId` (or `null` to clear all assignments) and optional `secondaryDepartmentIds`. A member with secondary departments must have exactly one primary department.
7. **Update a member's profile:** call `capability:organization.member.profile.update` with `userId` and any of `title`, `managerId`, `employeeId` and `costCenter` (`null` clears a field). Manager cycles are refused.
8. **Configure directory visibility and department policies:** set `setting:organization.directoryVisibility` (`everyone`, `own_and_descendants`, or `selected_departments`) and `setting:organization.directoryVisibleDepartments` at the organization or department layer via `capability:admin.setting.change`.
9. **Delegate department administration:** call `capability:organization.adminscope.assign` with `principalKind`, `principalId`, `scopes` (`{ departmentId, includeDescendants }`) and `privileges`; revoke immediately with `capability:organization.adminscope.revoke`.
10. **Bulk CSV onboarding and updates:** call `capability:organization.member.import.csv` with `dryRun: true` first to preview creates, updates, suspensions, new departments/groups, and per-row validation or formula-injection errors without mutating the database; confirm the summary with the administrator, then apply with `dryRun: false` (Admin › Directory › Bulk CSV import).
11. **Enable or sync a department Chat space:** call `capability:organization.department.space.set` with `id`, `enabled: true` (or `false` to disconnect) and optional `includeDescendants` (defaults to `true`). Requires Chat to be configured for the organization.
12. **Import departments and member fields from CSV:** always preview first with `capability:organization.department.import.csv` (`dryRun: true`) to review planned creates, updates, moves, warnings and errors without writing to the database; confirm with the administrator and apply atomically with `dryRun: false`.

## Outside the workspace

Nothing. Department hierarchy and profile fields live inside the organization's directory.

## Verify

- Call `capability:organization.department.list` and `capability:organization.department.get` to confirm updated names, display paths, heads and versions.
- Call `capability:organization.department.members` with `includeDescendants: true` and `false` to confirm membership queries match the intended primary and secondary assignments.
- Call `capability:organization.member.list` to verify each updated member's `primaryDepartmentId`, `secondaryDepartmentIds`, `title` and `managerId`.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Sibling name collision (`conflict`) | Another active department under the same parent already has that name; choose a distinct name or move under a different parent |
| Cycle refused (`conflict`) | A department cannot be moved under itself or a descendant, and a member cannot have themselves or a direct/indirect report as manager |
| Depth limit exceeded (`conflict`) | Creating or moving the subtree exceeds `setting:organization.departmentDepthLimit`; flatten the structure or raise the setting |
| Archive refused (`conflict`) | The department still has assigned members or active sub-departments; reassign members and move or archive child departments first |
| Secondary without primary (`invalid_input`) | Assigning secondary departments requires a primary department; supply `primaryDepartmentId` or clear `secondaryDepartmentIds` |
| `forbidden` | The caller is not an owner or administrator of the organization, or MCP administration (`setting:workspace.mcpAdministration`) is off |

## Undo

- **Rename / code / heads / profile:** call `capability:organization.department.update` or `capability:organization.member.profile.update` again with the previous values.
- **Move:** call `capability:organization.department.move` with the previous `parentId`.
- **Member departments:** call `capability:organization.member.departments.set` with the previous `primaryDepartmentId` and `secondaryDepartmentIds`.
- **Archive:** archived departments preserve history and cannot be unarchived here; create a new department if needed.

## Seat capacity (1–300 seats) and directory administration

- **Licensed seats:** Inspect utilization with `capability:organization.seats.get` and configure `setting:organization.seatLimit` (1–300), `setting:organization.seatEnforcement` (`hard` or `soft`), and `setting:organization.seatWarningPercent` with `capability:organization.seats.update`. Active non-guest members consume seats; guests and suspended members do not.
- **Directory sharing & fields:** Inspect directory rules with `capability:organization.directory.settings.get` and update `setting:organization.directorySharing`, `setting:organization.directoryExternalSharing`, `setting:organization.directoryVisibleFields`, and `setting:organization.directoryEditableFields` with `capability:organization.directory.settings.update`.
- **Custom directory attributes & profiles:** List definitions with `capability:organization.directory.attribute.list`, create/update with `capability:organization.directory.attribute.save`, delete with `capability:organization.directory.attribute.delete`, and update a member's phone, location, hide-from-directory flag or custom attribute values with `capability:organization.directory.profile.update`.
- **People analytics privacy threshold (minimum group size):** Read `setting:organization.privacy.minimumGroupSize` (default `10`, hard floor `5`) with `capability:organization.privacy.get` and update it with `capability:organization.privacy.update` (requires `organization.privacy.manage`, held by `Super administrator` and `Security`; values below `5` are refused and every change is audited). Any dashboard or report showing aggregate figures about people suppresses metrics whenever a cohort has fewer people than this threshold.
- **Starter pack department seeding:** Administrators can also seed an optional starter department tree and functional roles via `capability:organization.starterpack.preview` and `capability:organization.starterpack.apply` (Admin › Account › Starter packs), and clean up pack-owned empty departments with `capability:organization.starterpack.remove` after confirming with the administrator.
- **Departed member archive (Former members):** Mark a leaving active or suspended member as departed with `capability:organization.member.offboard` (captures their profile and department snapshot, revokes active sessions and OAuth tokens, ends personal agent delegations, and frees their licensed seat; refuses the sole active owner). Browse archived departed members with `capability:organization.member.former.list`, restore an un-erased departed member with `capability:organization.member.rehire` (enforces seat limits in hard mode), or permanently anonymize a departed member's personal snapshot with `capability:organization.member.erase` (`confirm: true`; ask the administrator first, and note that active BP21 legal holds block erasure until released). Control whether departed (non-erased) members keep their last profile photo in grayscale with `setting:organization.departed.showAvatar` (default `true`; disabling shows initial avatars instead).
