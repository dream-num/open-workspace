---
name: admin-meet-presentations
description: Configuring organization policy for in-call file presentations in Meet, including follower rights (`own` Drive access vs `view_only`) and presentation view operation throttling. For an administrator's agent; read it before changing Meet presentation settings.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Meet file presentations

Open Workspace {{version}}. Use this runbook when an administrator asks to control how participants interact with workspace files presented inside a Meet call — whether followers use their own Drive rights or are restricted to view-only for every presentation.

## Rules

1. **Never ask for a secret, and never repeat one.** Presentation policy settings contain no secrets; do not request or repeat any passwords, keys or tokens.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Confirm with the administrator before changing organization-wide presentation policy so hosts know whether followers can edit or comment during calls.
3. **Say what you could not verify.** State clearly if you could not verify the policy in a live call.
4. **Read, then change.** Always inspect the current version with `capability:admin.setting.list` before calling `capability:admin.setting.change` with `expectedVersion`.

## Check first

- Call `capability:admin.setting.list` with scope `organization` to read the effective values and versions of `setting:meet.present.followerRights` and `setting:meet.presentationThrottleMs`.
- Confirm whether the administrator wants followers to inherit their own Drive permissions (`own`, default) or be held strictly view-only (`view_only`) for all in-call file presentations.

## Steps

1. Read `setting:meet.present.followerRights` via `capability:admin.setting.list` (`scope: "organization"`) and note its `version`.
2. Call `capability:admin.setting.change` for `setting:meet.present.followerRights` with `value: "view_only"` (to restrict all followers to view-only, locking the presenter's "View only for this presentation" option) or `value: "own"` (to let each follower use their own Drive rights unless the presenter chooses view-only for that presentation), passing the read `expectedVersion`.
3. Optionally adjust `setting:meet.presentationThrottleMs` (50 to 5000 ms, default 200 ms) via `capability:admin.setting.change` if presentation view sync frequency needs tuning.
4. Every change is audited automatically and emits `meet.policy.changed`.

## Outside the workspace

No external service or machine-level configuration is required for `setting:meet.present.followerRights`; it takes effect live in the organization.

## Verify

- Call `capability:admin.setting.list` (`scope: "organization"`) and confirm `setting:meet.present.followerRights` reports the expected effective value.
- In an active call with a presented file, call `capability:meet.present.get` as a follower with Drive edit access and confirm `followerRightsPolicy` and `effectiveRights` match (`viewOnlyReason: "organization"` when `view_only`).

## When it fails

| Error | Cause and fix |
| --- | --- |
| `conflict` on `capability:admin.setting.change` | Another administrator updated the setting; re-read with `capability:admin.setting.list` and retry with the new `expectedVersion`. |
| `forbidden` | The caller lacks organization administration privileges, or MCP administration (`setting:workspace.mcpAdministration`) is disabled; apply the change in Admin › Apps › Meet instead. |
| `invalid_input` | `setting:meet.present.followerRights` only accepts `"own"` or `"view_only"`. |

## Undo

- Restore the default follower rights behavior by calling `capability:admin.setting.change` on `setting:meet.present.followerRights` with `value: "own"` and the current `expectedVersion` (or omitting `value` to clear the organization override).
