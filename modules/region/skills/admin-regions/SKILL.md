---
name: admin-regions
description: Setting where an organization's data lives and may go - the deployment's regions, the organization's residency policy for storing, processing and sending its data, asking the check before something is set up elsewhere, declaring where each provider keeps data, and planning a move to another region. For an administrator's agent; read it before changing a region.* setting or planning a move.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Regions and residency

Open Workspace {{version}}. Use this when an organization must keep its data in named regions, when a provider (a model connection, a mailbox provider, the media service, the recorder) is refused for where it runs, or when an administrator asks about moving the organization to another region. An organization belongs to one region. Its residency policy is three limits: where its data may be stored, where it may be processed, and where it may be sent. Not set, nothing limits it. The check that enforces them refuses an operation before it runs and writes each refusal to the audit log.

Registering regions, removing them and executing a move are the **deployment's administrators'**. The policy and planning a move are the **organization's administrators'**.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:region.region.list`: the regions of this deployment: the one it runs in and those its operator registered, each with its id, where it is, what it can keep and compute, and how many organizations belong to it.
- `capability:region.assignment.get`: the region the organization belongs to and since when, the residency policy in effect for storing, processing and sending, and whether a move is planned or under way.
- `capability:region.residency.check` with `action` `store`, `process` or `send`, and a `region` or, for `send`, a `destination` host: allowed or not, with the reason and what the policy allows instead. It does nothing but answer. Ask it before proposing any provider elsewhere.
- `capability:region.operations.get` (deployment's administrators): where each declared provider keeps and computes data, and settings waiting for a restart.

## Steps

### Registering the deployment's regions

1. The deployment's own region is `setting:region.id`, the variable `WORKSPACE_REGION_ID` on the server's machine; `local-primary` without it.
2. `capability:region.region.register` with an `id` such as `eu-central`, a `name`, the `place` it physically is, what it can keep (`storage`) and compute (`processing`), and `expectedVersion` 0 for a new one. Registering moves nothing. Register only what the operator states exists: a region is a claim about where machines are.

### The organization's residency policy

Each is a list, changed from the version it was read at. They narrow: an organization may allow less than the deployment, never more.

1. `setting:region.storeRegions`: besides the organization's own region, the regions its data may be kept in, backups, indexes, logs and copies included. To allow no other region, name the organization's own.
2. `setting:region.processRegions`: the regions its data may be computed on in: models, speech, recording and export included.
3. `setting:region.sendDestinations`: the outside destinations its data may be sent to: regions by id, and hosts such as `api.example.com` or `*.example.com`.

Ask first, and say what stops working: after a limit is set, whatever keeps, computes or sends the organization's data somewhere the policy does not name is refused, and a provider whose region is not declared counts as not allowed. Before setting a limit, read where the providers in use are (next section) and ask `capability:region.residency.check` for each.

### Declaring where providers keep data

A limit can only be honoured for a provider whose region is known. Each is declared where the provider is set up, by a region's id as `capability:region.region.list` names it:

- model connections: the connection's `region` (`admin-models`);
- people's mailboxes: `setting:mail.google.region`, `setting:mail.microsoft.region`, `setting:mail.imap.region` (`admin-mail-providers`);
- calls: `setting:rtc.mediaRegion` and `setting:recording.recorderRegion`, the deployment's (`admin-calls`).

Declare what the provider's own console or contract states. Never infer a region from an address.

### Moving an organization to another region

1. `capability:region.migration.plan` with the `target` and a `note` moves nothing: it checks the source, the target, the policy, the tasks in progress, the providers and what carries the data, and keeps the plan with what it found. It is refused outright where the policy forbids keeping the data in the target.
2. `capability:region.migration.get` reads the plan: read every check to the administrator. A check that blocks must be resolved; none is argued away.
3. Executing is the deployment's administrators': `capability:region.migration.execute` with the plan's `id` and the version that was reviewed. Ask first, every time: it copies the organization's data, cuts over and switches. It answers with a task; `capability:region.migration.get` says where it stands, with its recovery point and what became of the old copies, which are kept `setting:region.oldCopiesDays` days (30 unless changed).
4. `capability:region.migration.list` lists the organization's moves, newest first.

In this version nothing provides the transport that carries an organization's data to another region: a plan says so among its checks, and such a move cannot be executed. Do not promise a move; plan it and report what blocks.

## Outside the workspace

- **The operator's own records**: where each region's machines, database and object store physically are. The workspace cannot know; `place` is what the operator states.
- **Each provider's console or contract**: the region it keeps and processes data in (a Google Workspace data region, a Microsoft 365 geography, a model provider's region).
- **On the server's machine**: `WORKSPACE_REGION_ID`, and the deployment's own limits where it sets them for every organization.

## Verify

- `capability:region.assignment.get` shows the policy in effect after the change.
- `capability:region.residency.check` for each provider in use answers allowed, and for a region or host that should be refused answers not allowed with the reason.
- `capability:admin.audit.list` shows refusals made by the check since the change: each is something that stopped working, to be read with the administrator.
- Where data physically is cannot be verified from here: say that the regions are as declared, not as measured.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A provider is refused with the residency policy's reason | Its region is not declared, or is not in the list the policy allows. Declare it truthfully, or widen the policy if the administrator decides so; never declare a region to pass the check |
| A limit cannot be widened | It narrows: the deployment's limit is the most an organization may allow. The deployment's administrator widens it |
| `capability:region.region.remove` refused | It is the region the deployment runs in, one an organization belongs to, or one a move starts from or goes to |
| `capability:region.migration.plan` refused outright | The policy forbids keeping the data in the target |
| `capability:region.migration.execute` refused | A check blocks the plan, or the plan changed since it was reviewed: read it again |
| Calls have no audio or video for one organization | Its policy limits processing and the media service's region is not declared (`admin-calls`) |

## Undo

- A limit changed with no `value` gives the organization's own up and takes the deployment's again; not set anywhere, nothing limits it.
- `capability:region.migration.cancel` cancels a move that is planned, queued or copying: the organization stays where it is and what was copied is removed. It is refused during the switch, which ends by itself, and for a move that has ended.
- `capability:region.region.remove` takes a registered region off the list. No data is touched. Ask first.

## At-rest service coverage and department data regions

- `capability:region.compliance.report` summarizes at-rest data region compliance across all Phase 1 services (Drive, Office, Mail, Calendar, Chat, Meet, Groups, Audit, AI/Copilot and Sites) and department overrides.
- `capability:region.department.list` lists active departments with their direct or inherited data region.
- `capability:region.department.set` assigns a registered storage region override to a department (verified against storage capabilities and residency policy), and `capability:region.department.clear` restores inheritance from the parent department or organization.
