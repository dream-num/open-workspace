---
name: ops-collaboration
description: Diagnosing and remediating live document collaboration issues, WebSocket room drops, and Office collaboration session errors. Required privilege is workspace.services.manage. Read when collaboration sessions degrade or editors disconnect.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Real-time collaboration

Open Workspace {{version}}. Use this operations runbook when document editors experience live collaboration disconnects, room sync lag, or WebSocket session errors. **Required privilege:** `workspace.services.manage`.

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for database passwords, Redis secrets, or Univer license keys in conversation.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Draining collaboration rooms or toggling workspace services affects live editors; always propose via `ask_for_plan` with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** Report reverse proxy WebSocket timeout settings, load-balancer sticky sessions, or browser network errors that cannot be verified from the server.
4. **Run read-only diagnostics without asking.** Inspect collaboration rooms, database health, and event queues first.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open collaboration incidents.
- `capability:admin.incident.diagnose`: run read-only `ops-collaboration` diagnostics without asking.
- `capability:admin.monitoring.health.get`: inspect live WebSocket counts, active collaboration rooms/participants, database ping/pool, and Redis bus status.
- `capability:workspace.cluster.get`: inspect cluster node heartbeats and load when clustered.

**Likely root causes:** collaboration process (`apps/collab`) restarted or saturated; database connection pool contention; reverse proxy dropping idle WebSocket upgrades; Redis bus interruption in multi-node clusters.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:admin.monitoring.health.get`, `capability:workspace.cluster.get`).
2. Acknowledge the incident with `capability:admin.incident.acknowledge`.
3. Propose a remediation plan via `ask_for_plan` showing the effect preview (verifying collaboration database connectivity and cleanly flushing pending saves without losing user drafts).
4. After human confirmation, execute `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "collab.verify-and-drain"`).
5. Once live sessions stabilize, resolve the incident with `capability:admin.incident.resolve`.

## Outside the workspace

Restarting the `apps/collab` container, tuning Nginx/Envoy WebSocket read timeouts, and scaling PostgreSQL connection pools are performed in host infrastructure.

## Verify

- Call `capability:admin.monitoring.health.get` and verify database state is `up`, bus state is `up`, and collaboration WebSocket counts are stable.
- Confirm `capability:admin.incident.get` shows verified recovery.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Editors continue disconnecting | Proxy timeout or collaboration worker crash loop. Fallback: inspect proxy WebSocket upgrade headers/timeouts and restart `apps/collab`. |
| Emergency Stop active (`conflict`) | Remediation is blocked until Emergency Stop is lifted (`capability:admin.emergencystop.get`). |

## Undo

- Collaboration diagnostics and save flushes are non-destructive; if a service toggle was changed, restore it with `capability:workspace.module.turn` after confirming with the administrator.
