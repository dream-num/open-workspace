---
name: ops-backups
description: Diagnosing and remediating missed, stale, or failed workspace backups and post-restore holds. Required privilege is admin.retention.manage. Read when daily patrol reports stale backups or when investigating backup and restore incidents.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Backups and restore readiness

Open Workspace {{version}}. Use this operations runbook when daily patrol detects a missed or overdue backup or when backup verification fails. **Required privilege:** `admin.retention.manage` (and deployment admin scope for host backup/restore holds).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for backup encryption keys or S3 credentials in chat; refer the administrator to host environment configuration.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Releasing a restore hold, deleting old exports, or triggering backup retention changes must always be proposed via `ask_for_plan` with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** State clearly when off-host backup storage or restore dry runs could not be checked from this server.
4. **Run read-only diagnostics without asking.** Inspect patrol runs, storage health, and retention holds before proposing changes.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open backup incidents and correlated evidence.
- `capability:admin.incident.diagnose`: run read-only backup diagnostics and inspect proposed remediation steps.
- `capability:admin.patrol.list`: check when the last verified backup passed.
- `capability:admin.monitoring.health.get`: verify database and storage dependency health plus available disk space.
- `capability:admin.retention.rule.list` and `capability:admin.retention.hold.list`: confirm active retention rules and legal holds before cleanup.

**Likely root causes:** backup target disk full; expired object-storage credentials; database lock or read-only replica interruption; un-released post-restore hold.

## Steps

1. Run `capability:admin.incident.diagnose` and `capability:admin.patrol.list` to verify backup age and dependency readiness.
2. Acknowledge or assign the incident with `capability:admin.incident.acknowledge` or `capability:admin.incident.assign`.
3. Propose the remediation plan via `ask_for_plan` showing the effect preview (running a verified backup snapshot without overwriting prior backups).
4. After human confirmation, run `capability:admin.incident.remediate` with `confirmed: true` and `stepId: "backup.rerun-verify"`.
5. Once backup integrity is confirmed, resolve the incident with `capability:admin.incident.resolve`.

## Outside the workspace

Off-site backup buckets, cron/systemd backup timers on the host machine, and encrypted cold-storage replication are operated outside the workspace API.

## Verify

- Run `capability:admin.patrol.run` and verify the `patrol.backups` check reports `ok`.
- Confirm `capability:admin.incident.get` shows the verified remediation step and updated runbook effectiveness stats.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Backup verification still fails | Target storage may be full or unreachable. Fallback: inspect disk capacity (`ops-disk-and-storage`) and host S3/filesystem permissions before re-running. |
| Emergency Stop active (`conflict`) | Remediation is blocked until a Super administrator or Security administrator lifts Emergency Stop via `capability:admin.emergencystop.lift`. |

## Undo

- Verified backup snapshots are additive and non-destructive; if a newly configured retention rule caused unexpected pruning, adjust it with `capability:admin.retention.rule.save` after confirming with the administrator.
