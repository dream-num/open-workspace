---
name: admin-storage-quotas
description: Managing organization pooled storage (5 TB per active licensed seat by default), expanding storage pool capacity, configuring default per-user limits, per-user overrides and per-shared-drive quotas, and reviewing cross-app usage and cleanup recommendations across Drive, Mail, Chat and Meet. For an administrator's agent; read it before reading storage reports or changing storage limits.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Pooled storage and quotas

Open Workspace {{version}}. Use this when an administrator wants to inspect the organization's shared storage pool across Drive, Mail, Chat and Meet, expand pool capacity, set default per-user or per-shared-drive quotas, or identify top storage consumers and reclaimable Trash/drafts. In Admin: Billing › Storage.

## Rules

1. **Never ask for a secret, and never repeat one.** Storage configuration holds only numeric byte quotas, thresholds and optional notes; never paste secrets or private file contents into notes.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Confirm with the administrator before lowering `perSeatBytes`, `extraPoolBytes`, `defaultUserLimitBytes`, or a per-user/per-shared-drive `limitBytes`, or enabling `enforceHardLimit`, naming who or which shared drive will be affected and waiting for a yes.
3. **Say what you could not verify.** Name any app contributor or check that has not been run yet in your answer.
4. **Deletions are always permitted.** Never advise disabling deletions to manage space; hard quota enforcement refuses only new uploads, copies and writes while always allowing Trash moves and permanent deletions so people can free space.

## Check first

- `capability:admin.storage.overview`: returns the organization's total pool (`licensedSeats * perSeatBytes + extraPoolBytes`), used and remaining bytes, per-app breakdown (`drive`, `mail`, `chat`, `meet`), top users, top shared drives, current limits and cleanup recommendations.
- `capability:admin.storage.limits.get`: reads the current pool configuration and every active per-user and per-shared-drive override.
- `capability:admin.storage.users.list`: lists members with per-app usage, effective quota limit, override status and alert state (supports `query` and `limit`).
- `capability:admin.storage.drives.list`: lists shared drives with file counts, Trash bytes, total bytes, configured quota and alert state (supports `query` and `limit`).

## Steps

1. **Expand the organization storage pool**: call `capability:admin.storage.limits.set` with `extraPoolBytes` (bytes added on top of `licensedSeats * perSeatBytes`) or adjust `perSeatBytes` (defaults to `5 TB` = `5,497,558,138,880` bytes per active licensed seat).
2. **Configure organization default limits and thresholds**: call `capability:admin.storage.limits.set` with `defaultUserLimitBytes` (or `null` for unlimited within the shared pool), `warningPercent` (1–99, default 80), `criticalPercent` (1–100, default 95), and `enforceHardLimit` (default `true`).
3. **Set or clear a per-user override**: call `capability:admin.storage.limits.set` with `userLimit: { userId, limitBytes, note }` (pass `limitBytes: null` to clear the override and inherit the organization default).
4. **Set or clear a per-shared-drive quota**: call `capability:admin.storage.limits.set` with `driveLimit: { driveId, limitBytes, note }` (pass `limitBytes: null` to remove the shared drive cap).
5. **Review cleanup recommendations**: inspect `cleanup` from `capability:admin.storage.overview` to see reclaimable Trash bytes, conflict drafts and the largest files in the organization.

## Outside the workspace

Expanding `extraPoolBytes` or `perSeatBytes` adjusts the logical organization storage pool in Open Workspace; on a self-hosted installation, ensure the underlying local volume (`WORKSPACE_DATA`) or S3-compatible object store has sufficient physical capacity.

## Verify

- Call `capability:admin.storage.overview` and `capability:admin.storage.limits.get` to confirm the updated pool total, overrides and alert states.
- Inspect `capability:admin.audit.list` with `kind: "admin.storage."` to verify every quota change was audited.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `forbidden` | The caller is not an organization owner or administrator, or `setting:workspace.mcpAdministration` is off for MCP callers |
| `invalid_input` | A byte count is negative or non-integer, or `warningPercent > criticalPercent` |
| `conflict` | The active organization changed before the write (`expectedWorkspace` mismatch); reload and retry |

## Undo

- Restore the default 5 TB per-seat pool and clear expansion by calling `capability:admin.storage.limits.set` with `perSeatBytes: 5497558138880`, `extraPoolBytes: 0` and `defaultUserLimitBytes: null`.
- Remove a per-user or per-shared-drive override by calling `capability:admin.storage.limits.set` with `limitBytes: null` for that `userId` or `driveId`.
