---
name: ops-mail-delivery
description: Diagnosing and remediating correlated mail delivery incidents including rising bounces, expiring mail TLS certificates, and changed DNS, SPF, DKIM, or DMARC records. Required privilege is mail.policy.manage. Read whenever mail delivery degrades or correlated mail signals open an incident.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Mail delivery

Open Workspace {{version}}. Use this operations runbook when rising bounces, deferrals, an expiring mail TLS certificate, or changed DNS/DKIM/SPF/DMARC records correlate into a unified mail delivery incident. **Required privilege:** `mail.policy.manage` (routed strictly to holders via `capability:admin.whoCan`, never broadcast to unrelated administrators).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for SMTP passwords, DKIM private keys, or relay tokens in chat; direct the administrator to Admin › Apps › Workspace mail or Admin › Apps › Mail.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Changing mail routing, gateway policies, TLS certificates, or sending test deliveries must always be proposed as a plan via `ask_for_plan` with an effect preview and run only after human confirmation.
3. **Say what you could not verify.** Clearly report external DNS resolver caching, remote MTA blocklist listings, or third-party registrar changes that cannot be verified locally.
4. **Run read-only diagnostics without asking.** Inspect correlated incident evidence, DNS/DKIM state, delivery search, and TLS expiry before proposing changes.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect the correlated mail delivery incident, all merged signals (bounces, TLS cert, DNS/DKIM), and owner routing.
- `capability:admin.incident.diagnose`: execute read-only `ops-mail-delivery` diagnostic checks without asking to surface root causes and proposed steps.
- `capability:mail.deliverability.check` and `capability:mail.deliverability.records`: inspect live SPF, DKIM, DMARC, and MX verification state.
- `capability:mail.gateway.get`: inspect the configured organization mail gateway route.
- `capability:outbound.sender.get`: verify the workspace outbound sender configuration.
- `capability:admin.context.explainSetting`: explain any mail policy setting that is locked or overridden.

**Likely root causes:** changed or broken DNS DKIM/SPF/DMARC TXT records causing remote rejections; expiring TLS certificate causing STARTTLS failures; upstream SMTP gateway rejection or blocklist entry.

## Steps

1. Run read-only diagnostics (`capability:admin.incident.diagnose`, `capability:mail.deliverability.check`, `capability:mail.delivery.get`) without asking.
2. Acknowledge the incident with `capability:admin.incident.acknowledge`, or reassign to another `mail.policy.manage` holder via `capability:admin.incident.assign`.
3. Present the proposed remediation plan to the administrator via `ask_for_plan` with full effect preview (re-verifying DNS/DKIM and running `capability:mail.deliverability.test` or `capability:outbound.message.test`, and rotating any expiring TLS certificate).
4. After explicit human confirmation, execute the confirmed step via `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "mail.restore-dns-dkim"` or `"mail.renew-tls-cert"`).
5. Verify delivery recovery and record resolution with `capability:admin.incident.resolve`.

## Outside the workspace

Authoritative DNS zone edits (SPF, DKIM TXT, DMARC, MX records), external blocklist delisting requests, and third-party SMTP relay account limits are managed in your DNS registrar or mail provider console.

## Verify

- Call `capability:mail.deliverability.check` and verify SPF, DKIM, and DMARC pass cleanly.
- Run `capability:mail.deliverability.test` or `capability:outbound.message.test` (when confirmed) and confirm delivery succeeds with 0 bounces.
- Confirm `capability:admin.incident.get` shows `verified: true` on the remediation action and updated runbook effectiveness metrics.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Verification fails after DNS/DKIM check | DNS TTL has not expired or DKIM selector still mismatches. Fallback: inspect mail gateway routing (`capability:mail.gateway.get`) and switch to backup SMTP relay via `capability:mail.gateway.set`. |
| Repeated remediation failures trigger runbook revision | Check `runbookStats.revisionProposedAt` on `capability:admin.incident.get` and review/update the organization's mail operations procedure. |
| Emergency Stop active (`conflict`) | Remediation is paused until a Super administrator or Security administrator lifts Emergency Stop via `capability:admin.emergencystop.lift`. |

## Undo

- If a mail routing rule or gateway change caused regressions, revert the rule or restore the previous outbound sender configuration in Admin › Apps › Workspace mail and re-verify with `capability:mail.deliverability.check`.
