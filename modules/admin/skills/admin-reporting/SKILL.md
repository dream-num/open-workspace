---
name: admin-reporting
description: Reading what happened in an organization and keeping its work moving - organization trend summaries, app adoption and member or administrator activity reports, the audit log and its export as CSV or JSON, security alerts in Alert Center, the organization's events and how long they can be read back, its tasks with cancelling and retrying them, and the organization's services turned on or off. For an administrator's agent; read it before running reports, triaging security alerts, exporting the audit log, cancelling or retrying a task, or turning a service off.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Reports, audit, security alerts, events, tasks and services

Open Workspace {{version}}. Use this when an administrator asks for organization usage trends, app adoption or member activity reports, wants to investigate who did something or export the audit log, needs to review security alerts in Alert Center, wants to know why a delivery or a flow's run is stuck, or wants a service off for the organization's people. The audit log records every act with who acted, through which app or agent, on what, and the outcome; never the content. In Admin: Reporting › Reports, Reporting › Audit and investigation, Security › Alert center, Reporting › Tasks, and Apps › Overview for the services.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.report.trends`: daily and period-wide organization trends (active users, files created/shared/downloaded, meetings, messages, sign-ins, failed sign-ins, AI runs and administrative actions).
- `capability:admin.report.apps`: organization-level app adoption across Drive, Office, Chat, Meet, Calendar, Contacts, Mail, Sites, Flows, Copilot and Admin.
- `capability:admin.report.activity`: member and administrator activity report filterable by actor, role (`all`, `admins`, `members`), capability kind and period, with optional CSV export.
- `capability:admin.alert.list` and `capability:admin.alert.get`: security alerts raised for the organization in Alert Center, with triage status, severity and pre-computed audit investigation filters.
- `capability:admin.security.posture.get`: live security posture evaluation and 0–100 score across authentication, transport, sharing, mail, directory, and governance controls, with prioritized remediation links to Admin pages (Admin › Security › Security posture).
- `capability:admin.audit.list`: the audit log, newest first, filtered by S15 event `family` (`email`, `groups`, `search`, `profile`, `rules`, `takeout`), family-specific filters (`sender`, `recipient`, `messageId`, `deliveryStatus`, `ruleId`, `exportStage`, `exportScope`, `searchScope`, `changeKind`), person, capability, outcome, resource, task, operation, grant, agent or free-text `query`.
- `capability:admin.task.list` with `states` such as `failed` or `waiting`, and a `queue`: each task with where it stands, what it waits for, its attempts and its last error.
- `capability:admin.event.list`: the organization's events, newest first, as subscribers receive them.
- `capability:workspace.module.list`: the deployment's services, whether the server runs each and whether the organization has it.
- `capability:admin.export.sources` and `capability:admin.export.list`: the apps that can be exported for the organization and past data export jobs.

## Steps

1. **Organization trends, app adoption and activity**: call `capability:admin.report.trends` for daily totals (`days`, default 7, or `from`/`to`), `capability:admin.report.apps` for per-app active users and adoption rates (`days`, default 30), and `capability:admin.report.activity` filtered by `role` (`all`, `admins`, or `members`), `actor`, `kind`, and optional `format` `"csv"` for an OWASP-escaped spreadsheet export.
2. **Who did it**: `capability:admin.audit.list` with the filters the question gives (including free-text `query`, `kind`, `actor`, `resource`, `outcome`, and a period with `from` and `to` in milliseconds). Read the records as they are; do not guess at what is not there.
3. **The audit log as a file**: `capability:admin.audit.export` with the same filters and `format` `csv` (for a spreadsheet) or `json` (for a program), at most `limit` records (10,000 unless fewer); `truncated` says when there were more, and then narrow the period and export again. The file names people and files: it is the administrator's, and goes only where they say.
4. **Security alerts (Alert Center)**: inspect open alerts with `capability:admin.alert.list` and `capability:admin.alert.get`, or run `capability:admin.alert.evaluate` to scan recent audit activity for repeated failed sign-ins, SAML/SSO failures, admin privilege grants, untrusted-domain sharing refusals, mass downloads and data export requests. Triaging an alert (`capability:admin.alert.update` to acknowledge, resolve or dismiss with an assignee and resolution note) requires a signed-in administrator acting in person in Admin › Security › Alert center — delegated apps and agents are refused by design.
5. **A task that fails or waits**: read its last error and what it waits for. A task waiting for a request goes on once someone decides it (skill `admin-agent-permissions`): do not retry it. `capability:admin.task.retry` puts a failed or cancelled task back in its queue with its attempts counted afresh, after the cause is fixed; `capability:admin.task.cancel` stops one, at once while it waits and as soon as it can while it runs. A cancelled delivery or run does not happen: ask first, naming the task.
6. **Events read back**: an app or an administrator reads the organization's events back from a cursor for `setting:workspace.events.retentionDays` days (7), for what a subscription missed. The independent organization setting `setting:workspace.events.storageDays` controls dispatched event storage and Workbench history (30, 90, 180 or 365 days, default 90). Shortening it permits permanent deletion on the next hourly sweep. Extending it cannot recover deleted events or extend subscription replay.
7. **A service for the organization**: `capability:workspace.module.turn` with the `module` and `on`. Off, its capabilities are refused, its apps leave the launcher and its tasks stop at their next step; what it already did stays done. The services every other one stands on cannot be turned off. Ask first: it takes an app away from everyone. The list of services turned off is `setting:workspace.servicesOff`.
8. **Organization and personal data export (Takeout)**: in Admin › Security › Data export, or by capability. Call `capability:admin.export.sources` to see the registered apps, then `capability:admin.export.create` with the selected `apps` (and optional `users` or `retentionDays`; defaults to `setting:admin.dataExportRetentionDays`, 30 days). Control whether non-guest members can request their own personal Takeout archive (`capability:admin.export.personal.sources`, `capability:admin.export.personal.create`, `capability:admin.export.personal.list`, `capability:admin.export.personal.get`, `capability:admin.export.personal.cancel`) with `setting:admin.memberTakeoutAllowed` (on by default). The job runs on the worker and writes a ZIP archive with a SHA-256 manifest into organization storage, never including secrets, password hashes, OAuth secrets, TOTP secrets, session tokens or private keys. Follow progress with `capability:admin.export.get` or `capability:admin.export.list` (optionally filtered by `scope`); download the archive from the job's `downloadUrl` while `ready` and unexpired (every request, start, completion, failure, download, expiry, cancellation and deletion is audited under `family: "takeout"`). Cancel a queued or running job with `capability:admin.export.cancel`, or delete a finished or expired archive with `capability:admin.export.delete` after asking first.
9. **File-based data import from other tools (Google Takeout, Feishu, DingTalk, generic files)**: in Admin › Security › Data import (or Drive for members importing their own data). Every import runs a dry run first with `capability:admin.import.preview` (accepting a `.zip` archive or batch of files, optionally targeting an active non-guest member via `targetUserId`), writing zero Drive, Calendar, or Contacts data and explicitly skipping chat history. After reviewing what will import and what will be skipped, confirm and enqueue background execution with `capability:admin.import.start`, track progress and per-item results with `capability:admin.import.get` or `capability:admin.import.list`, or stop an active job with `capability:admin.import.cancel`. Individual `.ics` calendars can also be imported directly with `capability:calendar.ics.import`.

## Outside the workspace

Nothing. Where an export goes, and who may read it, is the organization's rule to follow.

## Verify

- An export answers its file's name and media type, and `truncated` false for a complete one.
- `capability:admin.task.list`: the task retried is queued or done, the one cancelled is `cancelled`.
- `capability:workspace.module.list`: the service on or off for the organization.
- Say that the audit log shows what the workspace recorded, not what happened outside it.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A retry fails again the same way | The cause is still there: its last error names it. Fix that first |
| A service cannot be turned off | Every other service stands on it, as Accounts, Organizations, Permissions, Admin, Drive and Data regions do |
| The export is `truncated` | More records than `limit`: narrow the period or the filters |
| A subscriber missed events older than the retention | They are no longer readable back; the audit log still has the acts |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A service turned off is turned on again with `capability:workspace.module.turn`; tasks it stopped are retried by hand where they should still run.
- A cancelled task is put back with `capability:admin.task.retry`. A retried delivery that already reached its receiver is delivered again: ask first.
- An exported file cannot be called back.
