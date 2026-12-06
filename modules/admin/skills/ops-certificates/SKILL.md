---
name: ops-certificates
description: Diagnosing and remediating expiring or invalid HTTPS, LAN, and gateway TLS certificates in Open Workspace. Required privilege is admin.security.manage. Read before renewing TLS certificates, investigating TLS expiry patrol warnings, or handling certificate incidents.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: TLS certificates

Open Workspace {{version}}. Use this operations runbook when daily patrol or health monitoring detects a TLS certificate within 14 days of expiration or a TLS handshake failure. **Required privilege:** `admin.security.manage` (and deployment admin scope for host-level HTTPS enrollment).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask an administrator to paste private TLS keys into the conversation; direct them to Admin › Account › HTTPS and device trust or host certificate files.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Certificate rotation or transport policy changes affect every active connection; always propose mutating steps as a plan via `ask_for_plan` with an effect preview and execute only after explicit human confirmation.
3. **Say what you could not verify.** Name any external DNS record, ACME challenge, or upstream reverse proxy state that could not be probed from inside the workspace.
4. **Run read-only diagnostics without asking.** Inspect health, posture, and incident evidence first before proposing remediation.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open certificate incidents, correlated signals, and timeline.
- `capability:admin.incident.diagnose`: run read-only diagnostic checks for the certificate incident without mutating configuration.
- `capability:admin.monitoring.health.get`: inspect active TLS certificates (`public`, `lan`, `gateway`) and remaining validity seconds.
- `capability:admin.patrol.list`: check recent daily patrol certificate expiry predictions.
- `capability:admin.security.posture.get`: verify whether encrypted transport enforcement is healthy.
- `capability:admin.context.explainSetting`: inspect why transport settings such as `setting:identity.requireEncryptedConnections` apply or are locked.

**Likely root causes:** automated ACME challenge blocked by firewall or DNS drift; manual certificate nearing expiration without renewal; reverse proxy serving a stale certificate chain.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:admin.monitoring.health.get`, `capability:admin.patrol.list`) and confirm which certificate source (`public`, `lan`, or `gateway`) is expiring.
2. Acknowledge ownership with `capability:admin.incident.acknowledge` or hand off to a privilege holder discovered via `capability:admin.whoCan` using `capability:admin.incident.assign`.
3. Propose the remediation plan via `ask_for_plan`, showing the effect preview (renewing the certificate and reloading listeners without dropping database connections).
4. After human confirmation, execute the confirmed step with `capability:admin.incident.remediate` (passing `confirmed: true` and the chosen `stepId`) or correlate new evidence via `capability:admin.incident.correlate`.
5. Once recovery is verified, close the incident with `capability:admin.incident.resolve`.

## Outside the workspace

External DNS propagation, port 80/443 reachability for ACME HTTP-01 challenges, and upstream load-balancer or CDN TLS termination live outside Open Workspace and must be checked in your DNS or hosting console.

## Verify

- Call `capability:admin.monitoring.health.get` and verify every active TLS certificate has more than 30 days remaining.
- Call `capability:admin.patrol.run` to confirm the certificate patrol check reports `ok`.
- Confirm `capability:admin.incident.get` records a verified remediation action and updated runbook statistics.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Post-action verification still shows expiry <= 14 days | Renewal did not replace the active listener certificate. Fallback: check ACME reachability and upload a replacement certificate in Admin › Account › HTTPS and device trust. |
| Emergency Stop active (`conflict`) | Organization-wide Emergency Stop blocks automatic and runbook remediations. Inspect `capability:admin.emergencystop.get` and wait until a Super administrator or Security administrator lifts it. |
| Insufficient privilege (`forbidden`) | Only holders of `admin.security.manage` may handle certificate incidents; check `capability:admin.whoCan`. |

## Undo

- If a newly loaded certificate breaks clients, restore the previous valid certificate bundle in Admin › Account › HTTPS and device trust and reopen investigation notes via `capability:admin.incident.acknowledge`.
