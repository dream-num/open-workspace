---
name: admin-start-page
description: Configuring where members land after signing in - organization start page, ordered per-group overrides, and whether individuals may pick their own start page in Settings › General. For an administrator's agent; read before changing workspace.startPage or workspace.startPage.personal.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The workspace start page

Open Workspace {{version}}. Use this runbook to configure where people land after signing in (`#/`), managed in Admin › Account › Start page. Every signed-in member reads their effective start page with `capability:workspace.startpage.get`, and administrators update organization and group policies with `capability:workspace.startpage.set`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, or a visual check in the browser that you could not perform: name each in your answer.
4. **Read, then change.** Always inspect the current policy with `capability:workspace.startpage.get` before changing `setting:workspace.startPage` or `setting:workspace.startPage.personal`.

## Check first

- `capability:workspace.startpage.get`: reads the effective start page, the organization default (`setting:workspace.startPage`), whether personal overrides are allowed (`setting:workspace.startPage.personal`), whether Company home is designated and published, and the ordered list of per-group overrides.
- `capability:workspace.module.list`: confirms which services are running and enabled for the organization.

## Steps

1. **Set the organization default start page**: call `capability:workspace.startpage.set` with `scope: "organization"` and `target` set to an enabled app id (such as `drive`, `chat`, `mail`, `calendar`, `tasks`, `meet`, `sites`, or `company` when Company home is designated and published), or `null` to restore the default behavior. This writes `setting:workspace.startPage` at the `organization` scope.
2. **Add or update a per-group override**: call `capability:workspace.startpage.set` with `scope: "group"`, `groupId`, `target`, and an optional 0-based `order` for precedence when a person belongs to multiple groups. Pass `target: null` to remove a group override.
3. **Reorder group overrides**: call `capability:workspace.startpage.set` with `scope: "organization"` and `groupOrder` listing group IDs in priority order (first matching group wins).
4. **Control personal start page selection**: call `capability:workspace.startpage.set` with `scope: "organization"` and `personalAllowed` (`true` or `false`), which updates `setting:workspace.startPage.personal`. When `false`, personal choices are ignored and Settings › General hides the selector.

## Outside the workspace

No external systems need configuration. Deep links (`#/chat/...`, `#/file/...`, etc.) always take precedence over the configured start page.

## Verify

- Call `capability:workspace.startpage.get` again to confirm `organizationDefault`, `personalAllowed`, and `groupOverrides` reflect the saved state.
- Ask a member in an affected group (or one whose configured app is turned off) to reload `#/` and confirm they land on the expected app or fall back to Drive. You cannot observe their browser session directly.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `forbidden` | The caller lacks administrator privileges (`admin.settings.manage`) for organization or group scope, or `setting:workspace.startPage.personal` is off for personal scope |
| `invalid_input` | The target app is not installed, or `company` was chosen before Company home was designated and published |
| `not_found` | The specified `groupId` does not exist in this organization |

## Undo

- Clear the organization override with `capability:workspace.startpage.set` (`scope: "organization"`, `target: null`), remove a group override with `scope: "group"` and `target: null`, or restore `setting:workspace.startPage.personal` to `true`.
- `capability:admin.setting.history` records prior values for `setting:workspace.startPage` and `setting:workspace.startPage.personal`.
