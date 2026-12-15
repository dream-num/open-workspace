---
name: admin-drive
description: Administering Drive and files for an organization - the organization's sharing floors and the largest upload, a file's settings and access set or locked by an administrator without opening it, handing files over when someone leaves, shared drives with their members, managers and locked policies, and where protected places come in. For an administrator's agent; read it before changing a file's or a shared drive's settings, or a files or sharing setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Drive and files

Open Workspace {{version}}. Use this when an administrator wants to tighten or loosen how the organization's files may be shared, find a file and change who has access to it, give a shared drive that lost its managers a new one, or hand a leaver's files to a successor. **Managing is not reading**: nothing here opens a file's content, and an administrator gets no access to a file by managing it. A file's effective setting is the strictest of its own, its folders', its shared drive's and the organization's floor: settings narrow downwards, grants add up downwards.

Where things are in Admin: the organization's sharing floors in Admin › Apps › Permissions, the largest upload in Admin › Apps › Drive, a file in Admin › Apps › Files, shared drives in Admin › Apps › Manage shared drives, protected places in Admin › Security › Protected files (skill `admin-protected-files`).

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization`: `setting:files.allowSharedDriveCreation`, `setting:files.allowPersonalMoveToSharedDrive`, `setting:files.sharedDriveMaxItems`, `setting:files.sharedDriveMaxDepth`, `setting:files.sharedDriveMaxMembers`, `setting:files.allowFileCreation`, `setting:files.allowedCreationKinds`, `setting:files.maxUploadMegabytes`, `setting:files.maxPartMegabytes`, `setting:files.maxPartsPerFile`, `setting:files.newPartHours`, `setting:drive.approvals.requestAllowed`, `setting:drive.approvals.allowExternalApprovers`, `setting:authorization.shareWithMembers` and the floors `setting:authorization.minimum.collaborators_view`, `setting:authorization.minimum.collaborators_invite`, `setting:authorization.minimum.copy`, `setting:authorization.minimum.take_out` and `setting:authorization.minimum.comment`, each with its value, where it comes from and its version.
- Classification labels: `capability:drive.label.definition.list` (with `includeArchived: true` to review archived definitions) lists the organization's classification labels and typed fields.
- A file: `capability:drive.admin.file.search` by a part of its name or its owner (`after` pages on), then `capability:drive.admin.file.get`: what it is and where, who has access and through what, each setting in effect with where it comes from, what an administrator set and what is locked. Looking is recorded, since a name can say a lot: search for what the administrator asked, not around it.
- Shared drives: `capability:drive.admin.drive.list` (with `includeMemberCounts` to find those without managers) and `capability:drive.admin.drive.get` for one's members, settings and locks.

## Steps

For unauthenticated read-only text, check `setting:files.publicLinks`, `setting:files.publicLinkPassword` and `setting:files.publicLinkDays` under Drive. Public access starts off. Requiring passwords and shortening the lifetime also block existing links outside the policy. Relaxing a policy can restore access to a still valid link. Revoke the link from the file to end access permanently. Never request a password or public URL from the administrator.

To stop new shared drives (or grant department/group exceptions), use `capability:admin.setting.change` with `setting:files.allowSharedDriveCreation` at the organization, department or group scope. To control whether members may move personal My Drive files into a shared drive, set `setting:files.allowPersonalMoveToSharedDrive` (supports organization, department and group exceptions). To adjust shared-drive hard ceilings below Google Workspace Business Plus defaults, configure `setting:files.sharedDriveMaxItems` (up to 400,000), `setting:files.sharedDriveMaxDepth` (up to 20 nested folder levels), and `setting:files.sharedDriveMaxMembers` (up to 600 active members). Members inspect their effective shared-drive policy via `capability:drive.policy.shareddrive.get` and per-drive storage/limit standing via `capability:drive.drive.storage.get`. Restore the inherited value to use the deployment default again.

To restrict creating or uploading files across the organization or for a specific group, use `capability:admin.setting.change` with `setting:files.allowFileCreation` (true or false) or narrow `setting:files.allowedCreationKinds` (`doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`, `pdf`, `folder`, `upload`) at the version read. Members can inspect their effective policy with `capability:drive.policy.creation.get`.

A picture or other part of a file stays with the file, and counts in its storage, until the file is deleted for good or someone frees the file's space. `capability:drive.file.space.get` says how much of a file is pictures only older versions use, and `capability:drive.file.space.free` removes those; both are for the file's owner and its managers, one file at a time, so an administrator who is neither asks them. It cannot be undone, and older versions then show those pictures as removed: say so and ask before it is called. A picture that came in within `setting:files.newPartHours` and that the content never showed stays.

To control who may request file approvals or whether people outside the organization may be assigned as approvers across the organization, a department or a group, use `capability:admin.setting.change` with `setting:drive.approvals.requestAllowed` (true by default) and `setting:drive.approvals.allowExternalApprovers` (false by default). Members inspect their effective approval policy with `capability:drive.policy.approvals.get`.

To manage organization classification labels and typed fields (`selection`, `text`, `integer`, `date`, `boolean`), use `capability:drive.label.definition.create` to define a new label, `capability:drive.label.definition.update` to edit its name, color, description or fields from `expectedVersion`, and `capability:drive.label.definition.archive` to retire a label while preserving existing file attachments.

1. **The organization's floors.** Each `authorization.minimum.` setting is the lowest role a file's managers may allow for one act: seeing who has access, adding people, copying content, taking a copy out (downloading, printing, exporting, duplicating), commenting. Files set lower are held to it. `setting:authorization.shareWithMembers` off forbids sharing a file with every member at once. `setting:files.maxUploadMegabytes` is the largest upload; an organization may set it lower than the deployment, never higher. Change each with `capability:admin.setting.change` from its version, after `capability:admin.setting.preview`.
2. **One file's setting**: `capability:drive.admin.setting.change` with its `id`, the `key` (`collaborators.view`, `collaborators.invite`, `copy`, `take_out` (the common floor), `download`, `export`, `print`, `duplicate`, `comment`), the `value` (a role), the `expectedVersion` read, and a `lock` with a reason that the file's managers read, so that they cannot change it (`null` lifts it). It stays within the folders' ceilings and the organization's floors.
3. **One file's access**: `capability:drive.admin.access.grant` gives a person, a group or everyone in the organization a role, as a manager could, to add a manager to a file whose owner left, say; `capability:drive.admin.access.revoke` removes a grant given on the file itself (one on a folder above is removed there). Both change who can open the file: ask first, naming the file, the person or group and the role. Never grant the administrator themselves: that would be taking the file over, which is not offered.
4. **Handing over**: `capability:drive.admin.file.transfer` gives one personally owned file or folder to another member, who becomes its owner; the previous owner keeps editing while they belong to the organization. `capability:drive.admin.owner.transfer` hands everything a member owns to a successor at once, as when someone leaves: their My Drive, their Sites and flows kept as files, their place as the last manager of a shared drive, and what other modules keep in their name; their flows that ran as them are turned off until the successor turns them on. Both move data: ask first, naming both people. Running it again hands over only what is still theirs; files mounted from an outside source stay, listed with the reason.
5. **A shared drive**: `capability:drive.admin.drive.member.add` with a member's or a service account's `userId` and a `role` (`viewer`, `commenter`, `contributor`, `contentManager`, `manager`), which appoints a manager to a drive that has none without opening a file; `capability:drive.admin.drive.member.update` changes a role; `capability:drive.admin.drive.member.remove` takes a membership away, and its files stay with the drive. Its policies, each a switch with an optional lock and reason, with `capability:drive.admin.drive.setting.change`: `allowGuests`, `allowNonMembers` (files shared with people who are not members), `allowViewerCopies` (viewers and commenters may copy, print and download) and `creatorsManage` (whoever adds a file manages it; off, they keep the role they have in the drive). Read and update universal Shared Drive governance (owning department, dynamic organization/department default audience, multi-approver access request quorum, and controlled publishing) with `capability:drive.drive.governance.get` and `capability:drive.drive.governance.update` using `expectedVersion`. A member added, changed or removed, and a policy changed, change who can open or take out the drive's files: ask first, saying for whom.
6. **A place that needs approved browsers**: skill `admin-protected-files`.

## Outside the workspace

Nothing. Who leaves and who succeeds them, and which files are sensitive, are the organization's to say; ask, do not infer it from names.

## Verify

- `capability:drive.admin.file.get` again: the setting with its value, "set by an administrator", the lock and its reason; the access list as intended.
- `capability:drive.admin.drive.get`: the members, roles, settings and locks.
- `capability:admin.audit.list` shows each act with the value before and after. Say that you saw the file's record, not its content, and not what its people see.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A file's change is refused: a folder or the policy holds it | A folder above or the organization's floor is stricter: the answer names which. Change it there, or not at all |
| `conflict` | Someone saved since it was read: read again and change from the new version |
| A transfer is refused | The successor is not an active member of the organization, or the file is not personally owned (a shared drive's files belong to the drive) |
| A member cannot be added to a shared drive | Guests are not allowed there, or the person is not in the organization |
| A higher upload limit is refused | The deployment set a lower one, which an organization may not pass; only the server's administrator raises it |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A floor changed with no `value` takes the default again, and the upload limit changed with no `value` takes the deployment's value again, which the organization's could only narrow; `capability:admin.setting.history` has the value before.
- A file's or a shared drive's setting is set back with the same capability, and its lock lifted with `lock` `null`.
- A grant is revoked, a member removed, and access given back the same way. A transfer is undone only by transferring again, which the new owner's work since may make wrong: ask before.
