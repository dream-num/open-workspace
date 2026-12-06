---
name: ops-disk-and-storage
description: Diagnosing and remediating disk capacity warnings, linear full-disk ETA predictions, and organization storage pool pressure. Required privilege is admin.storage.manage. Read when daily patrol predicts disk exhaustion or storage quotas near limits.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Disk and storage capacity

Open Workspace {{version}}. Use this operations runbook when daily patrol predicts disk exhaustion (for example, "Disk full in about 20 days at this rate") or storage usage crosses warning/critical thresholds. **Required privilege:** `admin.storage.manage`.

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for S3 access keys or cloud credentials in conversation.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Adjusting storage quotas or deleting expired export archives must always be proposed via `ask_for_plan` with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** Note any underlying host volume, block device, or external object bucket metrics that are not exposed by the workspace API.
4. **Run read-only diagnostics without asking.** Read storage overview, monitoring disk metrics, and retention holds before proposing cleanup.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open storage incidents and growth metrics.
- `capability:admin.incident.diagnose`: run read-only disk and storage checks without asking.
- `capability:admin.storage.overview`: inspect pooled capacity, per-app usage breakdown, and cleanup recommendations.
- `capability:admin.storage.users.list` and `capability:admin.storage.drives.list`: identify top storage consumers.
- `capability:admin.patrol.list`: inspect disk exhaustion projections and projected full dates.
- `capability:admin.retention.hold.list`: ensure no legal hold blocks planned cleanup.

**Likely root causes:** unpurged expired data exports or trash; sudden surge in recordings or large uploads; undersized local data volume without S3 object storage.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:admin.storage.overview`, `capability:admin.patrol.list`) to quantify free space and daily growth rate.
2. Acknowledge the incident with `capability:admin.incident.acknowledge`.
3. Propose a remediation plan via `ask_for_plan` showing the effect preview (cleaning up expired non-held export archives and/or adjusting quotas with `capability:admin.storage.limits.set`).
4. After human confirmation, execute the step via `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "storage.reclaim-and-adjust"`) and apply approved quota changes via `capability:admin.storage.limits.set`.
5. Once disk pressure eases, close the incident via `capability:admin.incident.resolve`.

## Outside the workspace

Resizing underlying host disks, expanding cloud volumes, or provisioning an S3-compatible bucket requires infrastructure changes outside the workspace API.

## Verify

- Call `capability:admin.storage.overview` and `capability:admin.patrol.run` to confirm disk usage dropped and projected days-to-full exceeds 60 days.
- Confirm `capability:admin.incident.get` shows verified recovery.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Free disk space remains critical | Cleanup could not reclaim enough space (for example, legal holds retain data). Fallback: expand host disk capacity or migrate blobs to S3 object storage. |
| Emergency Stop active (`conflict`) | Remediation is blocked while Emergency Stop is active (`capability:admin.emergencystop.get`). |

## Undo

- Restore prior per-user or shared-drive quota settings via `capability:admin.storage.limits.set` after confirming with the administrator.
