---
name: admin-flows
description: Administering Flows for an organization - who may make flows and their limits, pausing a flow, the outside services flows call (connections, their keys and signing secrets, tests and approvals), and connectors (outside agents by their A2A card and MCP servers) with their audience, places, review and connections. For an administrator's agent; read it before changing an automation setting, connection or connector.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Flows, connections and connectors

Open Workspace {{version}}. Use this when an administrator wants to decide what the organization's people may do with flows, stop a flow, let flows call an outside service, or offer an outside agent or MCP server to people and in Chat. Three things are administered here, each on its own Admin page:

- **Flows' rules and limits**: settings, in Admin › Apps › Flows; and the organization's flows, in Admin › Apps › Flows of the organization.
- **Connections for flows**: an outside HTTPS service a flow's step calls, with the proof the workspace presents, the operations allowed, who may use it, what data it may receive and when its use waits for an administrator's approval. Admin › Apps › Connections for flows.
- **Connectors**: an outside agent registered by its A2A address, or an MCP server, offered to an audience and in places such as Chat, each person connecting their own account or using one the organization made. Admin › Connections › Outside services and agents.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization` for every `automation.` setting, with its value in effect, where it comes from, its lock and its version.
- `capability:automation.admin.flow.list`: every flow kept as a file in the organization, with its owner, whether it is on, whom it runs as, why it was paused, its starter, the capabilities it uses and its last runs. Nothing its runs read is shown.
- `capability:automation.admin.connection.list`: each connection with its address, its proof, its operations, who may use it, the kinds of data it may receive, its approvals, whether it is on and its last test. A secret is only said to be kept.
- `capability:automation.admin.approval.list` with `state` `waiting`: the flows waiting for an administrator to let them use a connection.
- `capability:automation.admin.connector.list`: each connector, an agent with its card and review state, an MCP server with its sign-in and its operations with theirs, its audience and places and how many connections it has.
- `capability:automation.admin.connector.get`: one connector in full detail, including each MCP operation's `previousApproved` snapshot, `descriptionDiff`, `schemaChanges`, `readOnlyChanged` flag, and `injectionScan` prompt-injection findings.
- `capability:automation.admin.connector.presets`: verified first-party search and reading presets (Tavily, Exa, Brave Search API, Parallel, Bocha, Alibaba Cloud IQS) annotated with G9 data residency policy status.
- `capability:automation.admin.connector.usage`: monthly outbound call counts aggregated by connection, department, and month (with S.1 cohort suppression and no per-person tracking).

## Steps

**Rules and limits.** Each is a setting, changed with `capability:admin.setting.change` from the version read; `capability:admin.setting.preview` shows what would be in effect first.

- Who makes flows: `setting:automation.allowFlows` (on by default; off, flows already on keep running), `setting:automation.blockedModules` (modules whose starters and steps flows may not use, by id, such as `mail`; flows that use one fail their checks).
- What a run may take: `setting:automation.stepsPerRun` (500), `setting:automation.branchesPerFlow` (20 conditional branches), `setting:automation.loopItems` (5,000), `setting:automation.aiStepsPerRun` (50), `setting:automation.activeScheduledActionsPerPerson` (10 active scheduled assistant actions per person), `setting:automation.runsPerDay` (6,000 runs of one flow in 24 hours), `setting:automation.waitDays` (30 days at one step), `setting:automation.callbackSeconds` (86,400 seconds for an outside service to call back).
- When a failing flow is paused: `setting:automation.pauseAfterFailedRuns` (0: not by count) and `setting:automation.pauseAfterFailingDays` (14).
- Where data may go: `setting:automation.connectionsPrivateOnly` keeps flows to connections marked as running on the company's own machines; `setting:automation.researchWeb` lets a research step search the web (none is connected yet, so a report says so); `setting:automation.peopleAddServers` lets people add MCP servers for their own use in Settings › Connections (off by default).
- Personal data sync connections and run history retention (BP52): `setting:automation.personalConnections.policy` controls who may add personal read-only PostgreSQL or HTTP API connections (`everyone` by default, or `selected` with `setting:automation.personalConnections.departmentIds` / `setting:automation.personalConnections.groupIds`, or `nobody`); `setting:automation.personalConnections.outboundWrite` is a decision 0042 safety floor (`ask_first` by default, or `forbidden`) so writing out of the workspace through a personal connection always requires explicit approval and cannot be loosened by a lower scope; `setting:automation.runDetailsRetentionDays` sets how long flow run step inputs and sample outputs (at most 20 sample rows per step, never bulk data) are retained (30 days by default, following Microsoft Power Automate and Zapier defaults). Call `capability:automation.runs.prune` to prune expired run details immediately.
- Data sync connections, nodes, grants, templates and personal oversight (BP52): manage organization and department data connections with `capability:automation.dataconnection.admin.create`, `capability:automation.dataconnection.admin.update`, and `capability:automation.dataconnection.admin.delete`, inspect published nodes with `capability:automation.datanode.admin.list`, publish/version/disable/delete nodes with `capability:automation.datanode.create`, `capability:automation.datanode.update`, and `capability:automation.datanode.delete`, manage hierarchical grants and cascading revocation with `capability:automation.datanode.grant.list`, `capability:automation.datanode.grant.create`, and `capability:automation.datanode.grant.revoke`, create organization service-account sync flows from templates with `capability:automation.template.datasync.create`, inspect all members' personal connection metadata (never secrets) with `capability:automation.dataconnection.personal.list`, and disable any member's personal connection (kill switch) with `capability:automation.dataconnection.personal.disable`.
- Incoming-webhook flow starters (BP52): `setting:automation.incomingWebhooks.enabled` controls whether members may create and receive signed external HTTP webhooks (`POST /workspace-api/automation/incoming/<token>`), configurable at the organization level and overridden per department. Disabling it immediately blocks creating new incoming webhooks, editing existing ones (except shutting them off), and triggering existing ones with `403`. Creating a webhook (`capability:automation.webhook.create`) or rotating its HMAC signing secret (`capability:automation.webhook.rotatesecret`) returns the signing secret once — never repeat it; organization administrators may use `capability:automation.webhook.list`, `capability:automation.webhook.get`, `capability:automation.webhook.update` (with `enabled: false` for emergency shutdown), and `capability:automation.webhook.delete` to inspect or shut down any webhook in the organization, including on private flows.
- Mentions in Chat of an outside agent: `setting:automation.mentionGrantDays` (how long a mention's consent request waits, 7 days), `setting:automation.mentionInputHours` (how long its task waits for its author's answer, 24), `setting:automation.mentionTimeoutMs` (30,000 milliseconds for the agent's final answer), and identity's `setting:identity.taskCredentialMaxSeconds` (3,600: the longest the credential a mention's task gives the outside agent lasts, within the hour of an access token).

**A flow.** `capability:automation.admin.flow.pause` with its `id` and a `reason` turns it off; its owner reads the reason in Flows, and someone who may edit it turns it on again. An administrator does not turn a person's flow on.

**A connection for flows.** Gather with the administrator: a name, the service's `https` address, the operations (each a name, a method and a path under the address, and whether it writes), who may use it (`everyone`, people or groups), the kinds of data it may receive (a module's id such as `drive`, or `input`, `outside`, `workspace`, `*`), whether it runs on the company's own machines (`private`) and where it keeps data (`region`), and whether a flow's first use, or each run that sends certain kinds of data, waits for approval. Then, by the kind of proof:

- `key` (a key the service issued, in a header) or `oauth` (client credentials: `tokenUrl`, `clientId`, `scope`): `capability:automation.admin.connection.create` with everything above and **no `secret`**. The administrator then types the key or the client secret into Admin › Apps › Connections for flows › the connection › **Key** or **Client secret** (on a kept connection, **New key** or **New client secret**). Go on when the list says a secret is kept.
- `signed` (every request signed with the connection's signing secret): its creation answers the signing secret once, so it is the administrator's to add, in Admin › Apps › Connections for flows › **Add connection**, where the secret is shown once for them to give the service. A new one later is **New signing secret** (`capability:automation.admin.connection.rotate`), also theirs: callbacks signed with the old one are taken for a day.

Change a connection with `capability:automation.admin.connection.update` from its `expectedVersion`, never with `secret`. Test it with `capability:automation.admin.connection.test`: it asks the address, or an operation that reads, with the connection's proof, and sends no data of the organization.

**Approvals.** For each waiting approval, tell the administrator the flow, whose it is, the connection and the kinds of data the run would send, and decide only on their word: `capability:automation.admin.approval.decide` with `approve` or `decline` and a `note` the flow's owner reads. Waiting runs go on, or fail with the note.

**A connector.**

- An outside agent: `capability:automation.admin.connector.create` with `kind` `agent` and its public `https` address. Its A2A card is read from the address's origin and held for review: read the card's name, description and skills to the administrator from `capability:automation.admin.connector.list`, and on their word admit it with `capability:automation.admin.connector.update`, `review` `allowed`, at the `expectedVersion` read. A changed card, or a new address, is held again until reviewed.
- An MCP server: `kind` `mcp`, its name, address, `signIn` (`oauth` with automatic or manual registration, `key` with the header, or `none`) and the operations to `allow` by name. A client secret is the administrator's to type into Admin › Connections › Outside services and agents › the server's Edit; do not pass `clientSecret`. `capability:automation.admin.connector.refresh` reads its tools again; a new or changed tool is held until allowed. Before allowing a changed or flagged tool, inspect its `descriptionDiff`, `schemaChanges`, `readOnlyChanged`, and `injectionScan` findings via `capability:automation.admin.connector.get`. If `injectionScan.flagged` is `true`, allowing the tool requires the administrator's explicit confirmation and `acknowledgeInjectionRisk: true` on `capability:automation.admin.connector.update` (or `create`), which is audited before saving.
- Who meets it: `audience` (`everyone`, people, groups) and `places` (`chat`, to be mentioned there). Narrowing the audience ends the personal connections of the people left out: say so before.
- A connection of the organization through a connector: `capability:automation.admin.connector.connection.create` with its name and who may use it (people, groups, or the ids of flows, which run as the organization's service account). A key for it is the administrator's to type into Admin, and an OAuth one is signed in afterwards by the administrator in Admin.
- The connections through a connector: `capability:automation.admin.connector.connections` lists each person's own, with the account they connected, its state and when it was last used, and the organization's with who may use them, never a token. `capability:automation.admin.connector.connection.update` changes an organization's connection's name or users from the `expectedVersion` read (never its `key`: that is typed into Admin), or turns any connection off, a person's own too, so that its next call is refused and its token is revoked where the service allows. Turning off someone's own connection stops their work through it: ask first, naming them.

## Outside the workspace

- At the outside service: the key, or the OAuth client (its token address, client id and secret, scope), for this workspace. For a `signed` connection, the service is given the signing secret Admin showed once and verifies requests with it by the Standard Webhooks scheme, and signs its callbacks with it. The administrator does this at the service; you have only their word for it.
- For organization OAuth, Admin offers automatic client registration for Atlassian, Intercom, Linear, monday.com, Notion, Sentry and Stripe. Only the built-in address supports it. If the provider needs an existing app, register the displayed callback URL and enter the client details in Admin. GitHub, Salesforce, HubSpot and Asana require a registered app for OAuth.
- For personal access, first check whether the organization already offers the service. Where members may add their own, guide them to Settings › Connections › Add a personal connection or Sources › Manage connections in their private secretary conversation. Choose the service by name. For GitHub, follow the link to create a fine-grained personal access token, restrict it to the repositories and permissions needed, and enter it only in the connection form. Never ask for it in chat or use a personal token for the team. Have the person test the connection on the card.
- For an outside agent: nothing, its card is public. Whether its owner is trusted is the administrator's decision, not yours.
- A service on the company's own network needs the deployment's `WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES` for callbacks and deliveries to private addresses; the administrator of the server sets it. For organization or department local SQLite data-sync connections, `setting:workspace.dataSync.sqliteDirs` (`WORKSPACE_DATA_SYNC_SQLITE_DIR`) optionally restricts allowed host directories while always blocking `WORKSPACE_DATA`.

## Verify

- `capability:automation.admin.connection.test`: ok with the service's status, and the connection's health in `capability:automation.admin.connection.list`.
- `capability:automation.admin.connector.list`: the agent `allowed`, the server's operations allowed, its audience and places as agreed.
- `capability:automation.admin.flow.list`: the paused flow off with its reason.
- You cannot run someone's flow or see the outside service. Say which tests you ran and that a real run of a flow through the connection was not seen.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A step stops and names `setting:automation.connectionsPrivateOnly` | The connection is not marked `private` and the organization keeps flows to private ones. Mark it only if it really runs on the company's machines |
| A run waits, `waitingFor` an approval | The connection asks approval for a first use or for that kind of data: `capability:automation.admin.approval.list` |
| The test answers that the service refused the proof | The key or client secret is wrong or missing: the administrator types it again in Admin |
| A connector's agent cannot be mentioned | Its card is not reviewed or changed since, it is off, the person is outside its audience, or `chat` is not among its places |
| A flow fails its checks naming a module | The module is in `setting:automation.blockedModules` |
| `conflict` | Someone saved since it was read: read again and change from the new version |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A setting changed with no `value` takes the level above again; `capability:admin.setting.history` has the value before.
- A connection or connector turned off (`enabled` false) stops at its next call and keeps everything; on again resumes.
- `capability:automation.admin.connection.remove` forgets a connection's secrets and approvals for good, and `capability:automation.admin.connector.remove` ends its connections and revokes their tokens where the service allows; `capability:automation.admin.connector.connection.remove` removes one connection. Flows that name them stop at that step. Ask first, and list the flows that use it from `capability:automation.admin.flow.list`.
- A declined approval is changed by deciding again.
