---
name: admin-document-management
description: Managing default branded documents and themes and the organization template gallery in Office - turning on automatic font, accent color, document header and slide theme defaults, and publishing, updating, archiving or deleting organization templates. For an administrator's agent; read it before changing office.branding settings or organization templates.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Office document branding and organization templates

Open Workspace {{version}}. Use this when an administrator wants newly created Docs, Smart Docs, Sheets and Slides to inherit organization branding automatically, or wants to manage reusable templates in the organization template gallery.

In Admin, open Apps › Files & documents. The two pages have separate navigation links and permission checks.

- **Template library** (`#/admin/p/office.document-management`) manages built-in and shared entries. **Template categories** sets the editor and audience for a group of uploads. Each managed category is a template type in the API.
- **Document branding** (`#/admin/p/office.document-branding`) sets the defaults for new files. A template library grant alone does not give access to this page.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes before deleting an organization template.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the current branding defaults with `capability:office.branding.defaults.get` or the organization settings with `capability:admin.setting.list` before updating. For template updates, read the current version from `capability:office.template.org.list` first and pass `expectedVersion`.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- Silent mentions belong to the author. The personal setting `setting:office.mention.quiet` defaults to off. The person can change it at the bottom of the Office @ picker. The caller can read it with `capability:office.mention.preference.get` and change it with `capability:office.mention.preference.set`. It leaves sharing and the organization's notification delay unchanged.
- `capability:office.branding.defaults.get`: current values and resolved effective defaults for `setting:office.branding.enabled`, `setting:office.branding.useOrgBrand`, `setting:office.branding.fontFamily`, `setting:office.branding.accentColor`, `setting:office.branding.headerText`, `setting:office.branding.slideTheme` and `setting:office.branding.sheetHeaderStyle`.
- `capability:office.template.org.list` with `includeArchived: true`: every published and archived organization template, its kind, category and version.
- `capability:office.worktree.storage`: active document worktree count, total bytes counted under Drive storage, and effective staleness settings (`setting:office.worktree.staleResyncDays`, `setting:office.worktree.staleDiscardDays`).

## Steps

1. **Configure default branded documents and themes**: call `capability:office.branding.defaults.set` (or `capability:admin.setting.change` on the individual `setting:office.branding.enabled`, `setting:office.branding.useOrgBrand`, `setting:office.branding.fontFamily`, `setting:office.branding.accentColor`, `setting:office.branding.headerText`, `setting:office.branding.slideTheme`, `setting:office.branding.sheetHeaderStyle` keys). Turning `setting:office.branding.enabled` on applies the effective font, accent color, header text, slide theme and spreadsheet header style to newly created Docs, Smart Docs, Sheets and Slides automatically.
2. **Publish an organization template**: call `capability:office.template.org.publish` with `title`, optional `category` and `description`, and either `sourceFileId` (a readable, non-protected Drive file) or `kind` (`doc`, `smartdoc`, `sheet`, `slide`) with optional starter `text`, `rows` or `slides`. Members instantiate published templates with `capability:office.template.org.use`. A template carries its pictures inside it: more than `setting:office.template.maxPictureMegabytes` (50 by default) is refused at publishing. Offer smaller pictures first, and raise the setting only when asked.
3. **Update or archive an organization template**: call `capability:office.template.org.update` with `id`, `expectedVersion` and the fields to change (`title`, `description`, `category`, `status`: `"published"` or `"archived"`).
4. **Delete an organization template**: ask the administrator to confirm first, then call `capability:office.template.org.delete` with `id` and `expectedVersion`. Files previously created from the template remain untouched.
5. **Manage document worktree staleness and storage**: read `capability:office.worktree.storage` first. Adjust `setting:office.worktree.staleResyncDays` (default 7 days before re-syncing and sending a P2 reminder) and `setting:office.worktree.staleDiscardDays` (default 30 days before discarding with notice and audit, keeping retention metadata) with `capability:admin.setting.change`. Ask the administrator before running an immediate stale sweep with `capability:office.worktree.sweepstale`.

## Outside the workspace

Nothing. Brand guidelines and template contents are the organization's own choices.

## Verify

- Call `capability:office.branding.defaults.get` again to confirm the effective font, accent color, header text and slide theme.
- Call `capability:office.template.org.list` to verify published and archived templates.
- Call `capability:office.worktree.storage` to verify active worktree counts, storage bytes and staleness thresholds.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `conflict` | Another administrator updated the template in between; read `capability:office.template.org.list` again and pass the new `expectedVersion` |
| `forbidden` | The caller lacks the required scope, or the source file is protected or cannot be duplicated |
| `invalid_input` | Check that accent color is `inherit` or `#rrggbb`, font is in the allowed list, and the template editor matches the source and type. Editors are `doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`, `pdf` and `site` |

## Undo

- Turn off automatic branding by calling `capability:office.branding.defaults.set` with `enabled: false`, or reset individual settings with `capability:admin.setting.change`.
- Unpublish a template by setting `status: "archived"` with `capability:office.template.org.update`. A deleted template must be published again from its source file.

## Manage built-in entries

- Use `capability:office.template.builtin.hidden` with `managedOnly` to see removals for the audiences this administrator manages.
- Call `capability:office.template.builtin.visibility` with the catalog id, kind, scope and hidden flag. Include the department id only for a department. A removal affects the product gallery for this audience. Other removals remain in force and existing files are unchanged.

## Maintain a shared template type

- Read `capability:office.template.type.list` for the types and destinations the current administrator may edit. A department role must carry `office.library.manage`. It grants no branding rights. Only a deployment administrator can share across organizations.
- Use `capability:office.template.type.create` with a name, kind, scope and, for a department only, its id. The editor and audience cannot change. Use `capability:office.template.type.update` with the current version to rename, reorder, retire or restore a type. Retirement hides published entries without deleting them.
- Use `managedOnly` and `includeArchived` when listing entries for maintenance. Pass the type id to publish. Confirm the audience and redistribution rights before sharing a file. A replacement takes a readable source file of the same kind, an `upload` containing a portable snapshot from that editor, document `text` or a self-contained Site's `files` including `index.html`. The Sites feature must be enabled to copy Sites. They start as unpublished drafts with no data bindings. Supply the version you read for updates and deletion.

## Inspect an uploaded cover

- Publication and replacement queue the saved version for rendering. The service needs `WORKSPACE_COVERS_URL` and a worker. Use `capability:office.template.org.cover` with the ID and version from the list. Pass `managedOnly` when inspecting an archived entry you manage.
- A ready result supplies the image and optional crop. A queued result can be checked again with backoff. An unavailable result means rendering is off. For a failed render, check the service and file before replacing the template. A preview failure does not undo a successful upload.
