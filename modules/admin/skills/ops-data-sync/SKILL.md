---
name: ops-data-sync
description: Diagnosing and remediating failing automation flows, BP52 data sync connection errors, schema drift, and export/import pipeline failures. Required privilege is automation.connections.manage. Read when data sync errors or failed flows open an incident.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Data sync and imports

Open Workspace {{version}}. Use this operations runbook when daily patrol or flow monitoring reports failing data sync connections, schema drift, repeated flow run failures, or archive import errors. **Required privilege:** `automation.connections.manage` (and `automation.flows.manage` for pausing flows).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask an administrator to paste database passwords, API tokens, or OAuth client secrets into chat; direct them to Admin › Apps › Data sync or Connections.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Pausing organization flows, acknowledging schema drift, or cancelling imports must always be proposed via `ask_for_plan` with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** Clearly report upstream database downtime, external API rate limits, or firewall rules that cannot be inspected from the workspace.
4. **Run read-only diagnostics without asking.** Inspect open incidents, flow runs, and connection health before proposing mutations.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open data sync incidents and error payloads.
- `capability:admin.incident.diagnose`: execute read-only `ops-data-sync` checks without asking.
- `capability:automation.admin.flow.list`: inspect active and failing organization flows.
- `capability:admin.patrol.list`: inspect patrol counts of failed flows and data sync errors.
- `capability:admin.import.list`: inspect failed or stalled file-based import jobs.

**Likely root causes:** upstream table schema changed (drift); external connection credentials expired; upstream API rate limits exceeded; malformed import archive.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:automation.admin.flow.list`, `capability:admin.patrol.list`).
2. Acknowledge the incident with `capability:admin.incident.acknowledge`.
3. Propose a remediation plan via `ask_for_plan` with an effect preview (pausing failing flows via `capability:automation.admin.flow.pause` to prevent error storms and re-testing the data connection).
4. After human confirmation, execute `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "datasync.pause-and-retest"`).
5. Once sync health is verified, resolve the incident with `capability:admin.incident.resolve`.

## Outside the workspace

Upstream database credentials, external SaaS API quotas, and network ACLs between Open Workspace and external databases are administered outside the workspace.

## Verify

- Run `capability:admin.patrol.run` and verify both `patrol.flows` and `patrol.data_sync` report `ok`.
- Confirm `capability:admin.incident.get` shows verified recovery.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Connection test still fails after pausing flows | Credentials expired or upstream host blocked access. Fallback: rotate connection credentials in Admin › Apps › Data sync and acknowledge schema drift. |
| Emergency Stop active (`conflict`) | Remediation is blocked while Emergency Stop is active (`capability:admin.emergencystop.get`). |

## Undo

- Re-enable any paused flow from Flows or Admin once the upstream connection and schema are verified healthy.
