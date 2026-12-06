---
name: ops-sign-in-anomalies
description: Diagnosing and remediating sign-in anomalies, brute-force authentication bursts, SAML/SSO failures, suspicious privilege grants, and activating or lifting the organization-wide Emergency Stop. Required privilege is admin.security.manage. Read for security incidents and emergency containment.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Sign-in anomalies and Emergency Stop

Open Workspace {{version}}. Use this operations runbook when Security Alert Center or AIOps detects repeated failed sign-ins, SAML/SSO rejections, suspicious privilege escalations, or when emergency containment is needed. **Required privilege:** `admin.security.manage` (and `admin.emergencystop.manage` — strictly Super administrator and Security role — for Emergency Stop).

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for user passwords, SAML signing private keys, or session cookies in conversation.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Revoking sessions, enforcing 2-Step Verification, or activating/lifting the organization-wide Emergency Stop must always be proposed via `ask_for_plan` with an effect preview and executed only after human confirmation.
3. **Say what you could not verify.** Clearly report external IdP logs, client IP reputation, or endpoint antivirus findings outside the workspace.
4. **Run read-only diagnostics without asking.** Inspect open alerts, audit records, active sessions, and posture before proposing containment.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open sign-in anomaly incidents and linked security alerts.
- `capability:admin.incident.diagnose`: execute read-only `ops-sign-in-anomalies` diagnostics without asking.
- `capability:admin.alert.list` and `capability:admin.alert.get`: inspect underlying Security Alert Center alerts.
- `capability:admin.audit.list`: inspect recent authentication and role-change audit entries.
- `capability:identity.session.list`: inspect active user sessions.
- `capability:identity.transport.get` and `capability:admin.security.posture.get`: verify transport encryption and MFA posture.
- `capability:admin.emergencystop.get`: check whether the organization-wide Emergency Stop is currently active.

**Likely root causes:** credential-stuffing or brute-force attack; expired SAML IdP signing certificate; compromised browser session or delegated token; unauthorized admin privilege grant.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:admin.alert.list`, `capability:admin.audit.list`, `capability:identity.session.list`).
2. Acknowledge ownership via `capability:admin.incident.acknowledge`.
3. For immediate org-wide containment (Super administrator or Security role only), propose activating Emergency Stop via `ask_for_plan`, then run `capability:admin.emergencystop.activate` with a clear `reason`. This immediately pauses all proactive Workspace Agent wakes and automatic AIOps remediations and displays a persistent banner across the workspace.
4. Propose targeted containment via `ask_for_plan` (ending compromised sessions with `capability:identity.session.end` and enforcing sign-in hardening with `capability:admin.setting.change`), then execute `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "signin.revoke-sessions-enforce-mfa"`).
5. Once containment is verified, lift Emergency Stop via `capability:admin.emergencystop.lift` (with human confirmation) and resolve the incident via `capability:admin.incident.resolve`.

## Outside the workspace

External identity provider (Okta, Entra ID, Google IdP) logs, corporate VPN/WAF IP blocks, and employee device MDM wipes are performed outside Open Workspace.

## Verify

- Call `capability:identity.session.list` and `capability:admin.audit.list` to verify suspicious sessions ended and failed sign-ins subsided.
- Call `capability:admin.emergencystop.get` to confirm Emergency Stop state matches the operator's intended posture.
- Confirm `capability:admin.incident.get` shows verified recovery.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Attack persists after revoking sessions | Compromised IdP account or active delegated app token. Fallback: activate Emergency Stop (`capability:admin.emergencystop.activate`), suspend the affected member, and rotate SSO signing keys. |
| Emergency Stop refused (`forbidden`) | Only Super administrators and the Security role (`admin.emergencystop.manage`) can activate or lift Emergency Stop; Services, Audit reader, and regular members are refused by design. |

## Undo

- Lift the organization-wide Emergency Stop with `capability:admin.emergencystop.lift` once safe so proactive Workspace Agent wakes and AIOps patrols resume immediately.
