---
name: ops-upgrades
description: Diagnosing and remediating workspace software upgrades, schema migration issues, post-restore holds, and cluster version mismatches. Required privilege is admin.setup.manage. Read during upgrade verification, migration warnings, or rollback decisions.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Upgrades and rollbacks

Open Workspace {{version}}. Use this operations runbook when an upgrade triggers readiness degradation, cluster version skew, or a post-restore hold that must be verified or rolled back. **Required privilege:** `admin.setup.manage` (and deployment admin scope for cluster/restore controls).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for container registry tokens, SSH keys, or database credentials in chat.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Releasing a restore hold or rolling back an upgrade impacts the entire deployment; always propose via `ask_for_plan` with an effect preview and execute only after human confirmation.
3. **Say what you could not verify.** State clearly when container image digests, host systemd units, or external database snapshots could not be verified through the API.
4. **Run read-only diagnostics without asking.** Inspect health, cluster state, restore status, and setup checklist before proposing changes.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open upgrade or migration incidents.
- `capability:admin.incident.diagnose`: run read-only `ops-upgrades` diagnostics without asking.
- `capability:admin.monitoring.health.get`: verify running version, readiness, worker state, and database health.
- `capability:workspace.cluster.get`: confirm every cluster node runs the expected release version.
- `capability:workspace.restore.get`: check whether a post-restore hold is active.
- `capability:admin.setup.get`: verify deployment setup state.

**Likely root causes:** partial rolling upgrade leaving mixed node versions; post-restore worker hold still engaged; new release missing required environment settings.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:admin.monitoring.health.get`, `capability:workspace.cluster.get`, `capability:workspace.restore.get`).
2. Acknowledge the incident with `capability:admin.incident.acknowledge`.
3. Propose a remediation plan via `ask_for_plan` with an effect preview (verifying node versions and, if a restore hold is ready, releasing it via `capability:workspace.restore.release`).
4. After human confirmation, execute `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "upgrades.verify-or-rollback"`).
5. Once all readiness checks pass, resolve the incident with `capability:admin.incident.resolve`.

## Outside the workspace

Pulling previous container image tags, executing host-level BP44 backup restores, and restarting cluster nodes are performed on the host infrastructure.

## Verify

- Call `capability:admin.monitoring.health.get` and verify `ready: true` and `status: "ok"`.
- Call `capability:workspace.cluster.get` and confirm all nodes report the same version.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Readiness stays degraded after verification | Upgrade introduced an incompatibility or failed dependency check. Fallback: follow the BP44 rollback procedure using the pre-upgrade verified backup snapshot. |
| Emergency Stop active (`conflict`) | Remediation is blocked until Emergency Stop is lifted (`capability:admin.emergencystop.get`). |

## Undo

- If releasing a restore hold causes unexpected background work, immediately activate Emergency Stop (`capability:admin.emergencystop.activate`) while investigating or rolling back to the verified pre-upgrade backup.
