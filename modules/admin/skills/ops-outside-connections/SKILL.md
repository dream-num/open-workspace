---
name: ops-outside-connections
description: Detecting and isolating unhealthy outside connections via per-connection circuit breakers, holding affected flow runs, and notifying declared stewards with optional display-only outside contact details. Required privilege is automation.connections.manage. Read when an outside connection breaker opens, credentials fail, callbacks are overdue, or sync lag rises.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Outside connections health and circuit breakers

Open Workspace {{version}}. Use this operations runbook when a per-connection circuit breaker opens (`automation.breaker.opened`), an outside connection reports rising error rates, high latency, credential errors (`refused_signin`, `oauth_refresh_error`, `aging_key`), overdue callbacks, or sync lag. **Required privilege:** `automation.connections.manage`.

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask a steward or administrator to paste API keys, OAuth client secrets, or outside admin credentials into chat; direct them to Admin › Apps › Connections for flows.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Resetting a circuit breaker manually, changing steward assignments, or rotating credentials must be proposed with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** Clearly report upstream vendor outages, external network failures, or outside account lockouts that cannot be inspected from the workspace.
4. **Never repair outside systems.** Open Workspace detects failures, isolates the failing path by holding affected flow runs, and notifies stewards; it never attempts to repair, patch, or reconfigure external systems.
5. **Never request outside admin credentials.** Do not ask for vendor admin accounts, root tokens, or external control-plane credentials.
6. **Never auto-email outside contacts.** Optional outside contact information (name, email, note) is strictly display-only for human stewards to escalate manually; Open Workspace never automatically emails or messages outside contacts.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect the single correlated incident opened for the affected connection.
- `capability:admin.incident.diagnose`: execute read-only `ops-outside-connections` diagnostic checks without asking.
- `capability:automation.health.list` and `capability:automation.health.get`: inspect breaker state (`closed`, `open`, `half_open`), rolling error rate, average latency, credential issue kind, overdue callbacks, sync lag, held runs count, stewards, and display-only outside contact.
- `capability:automation.outsideAgents.telemetry.summary`: inspect outside-agent outcome and feedback rates alongside optional OpenTelemetry GenAI telemetry (or `"no internal telemetry"` when absent).

**Likely root causes:** upstream external service outage or HTTP 5xx burst; refused sign-in or expired OAuth refresh token; aging API key requiring rotation; overdue signed callbacks or elevated sync lag.

## Steps

1. Run read-only diagnostics (`capability:admin.incident.diagnose`, `capability:automation.health.list`, `capability:automation.health.get`) to confirm the breaker state, held runs count, credential issue, and declared steward(s).
2. Acknowledge the correlated incident with `capability:admin.incident.acknowledge` and confirm stewards have been notified with any display-only outside contact details (manual outreach only — never auto-email).
3. If steward ownership, failure threshold, open duration, or display-only outside contact details are missing or outdated, update them after confirmation with `capability:automation.health.configureSteward`.
4. If external diagnostics report a new observation (such as a credential alert, overdue callback, or sync lag sample), record it with `capability:automation.health.recordObservation`.
5. Once the steward or external status page indicates the outside system has recovered, propose a controlled probe via `ask_for_plan` and run `capability:automation.health.probe` (or via `capability:admin.incident.remediate` with `confirmed: true` and `stepId: "outside-connections.probe-and-recover"`). A successful probe closes the circuit breaker and automatically resumes held flow runs.
6. Only if a manual override is explicitly approved after confirming external recovery, close the breaker with `capability:automation.health.resetBreaker`.
7. Resolve the incident with `capability:admin.incident.resolve` once recovery and held-run resumption are verified.

## Outside the workspace

External SaaS services, vendor APIs, partner webhooks, external OAuth identity providers, and vendor support desks are administered outside Open Workspace. Open Workspace isolates failures locally by holding flow runs and alerting internal stewards; it never repairs outside systems, never asks for outside admin credentials, and never emails outside contacts automatically.

## Verify

- Run `capability:automation.health.get` for the connection and verify `breakerState` is `"closed"`, `consecutiveFailures` is `0`, and `heldRunsCount` has drained as held flow runs resume.
- Confirm `capability:admin.incident.get` shows the recovery note or resolved state.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Probe fails while `half_open` | The external endpoint is still unhealthy; the breaker atomically returns to `open` and held runs remain safely paused. Keep the breaker open and let the steward escalate manually using the display-only outside contact. |
| `credentialIssueKind` is `refused_signin`, `oauth_refresh_error`, or `aging_key` | The connection's credentials are rejected or stale. Direct the steward or administrator to rotate or reconnect credentials in Admin › Apps › Connections for flows, then run `capability:automation.health.probe`. |
| Emergency Stop active (`conflict`) | Automated remediation is blocked while Emergency Stop is active (`capability:admin.emergencystop.get`). |

## Undo

- Re-adjust steward assignments, failure threshold, open duration, or display-only outside contact with `capability:automation.health.configureSteward`.
- If a breaker was closed prematurely while the external service is still failing, subsequent failed observations automatically re-open the breaker once `failureThreshold` is reached.
