# Identity: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## RT1 Web session inputs

Exercise admin removal and sign-out across fresh [session batches](../../platform/database/src/postgres/postgres.test.ts). Check session expiry, organization switching and forced sign-out through the [HTTP and MCP entry points](../../apps/api/src/session-control.test.ts) on both storage engines.

## BP18: Account and data protection policies

Needs: K7, K8, EN1. Requirements and scenarios: [requirements-business-plus.md](../../docs/requirements-business-plus.md#account-and-data-protection-policies).

1. Step A, session control: the two lifetimes, the sign-in time on an app's tokens, an administrator's sign-out, Admin › Security › Session control (migration 340). Done
2. Step B, the second step required by organization and group with an enrollment period, and security keys for chosen people
3. Step C, the password policy and the report of accounts that do not comply
4. Step D, encrypted connections and trusted partner domains
5. Step E, the export of an organization's data on the worker
6. Step F, SAML as a service provider if it fits without a heavy dependency

Proves: ADT-01 to ADT-09.

Can run beside: nothing else in `modules/identity/server/index.ts` and `apps.ts`, which every step touches.

## W4: Accounts without membership

Needs: W3.

1. Split what belongs to `modules/organization`; the first person no longer takes over by id but becomes the first administrator

Proves: AT-03.

Can run beside: W4 of `modules/organization`.

## W9: Programs

Needs: W5.

1. Authorization endpoints, client registration, tokens with audience
2. Delegation and the task's scope in the execution context
3. The device flow for the CLI

Proves: AT-13, AT-28, AT-29.

Can run beside: `protocols/mcp`, `apps/cli`.

## K5: The embedded editor for apps

Needs: W10, K1. [Decision 0013](../../docs/decisions/0013-clients.md), [design/clients.md](../../docs/design/clients.md).

1. The contract in `platform/core/src/embedding.ts`: `identity.embed.session.create`, the app audience, the bridge's names, the WebView's entry, and the `closed`, `error` and `close` messages (done)
2. The session on the server, bound to the app's grant and to one file, with the person's role narrowed by the grant (done, `apps/api/src/embedding.ts`)
3. The page: W10's embedded editor at `/embed/editor?host=app` over the app's bridge, renewing in place, with Back and the closing handshake (done, `platform/client-core/src/embed/`)
4. Comparison with Google Docs opened from Google Drive's app on a phone, measured into `docs/ui/editor.md` (not done: no access to Google's apps in this step)

Proves: "an app opens, edits and saves a document without a browser session" (`apps/api/src/embedding-app.test.ts` on SQLite and PostgreSQL, `tests/embed.spec.ts`).

## K6: Service accounts and consent

Needs: K1, W4. [Decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md).

1. Contracts in `platform/core/src/`: the principal kind `service`, `service-account.ts` with the capabilities, the events and what the consent page is told; the port `SERVICE_ACCOUNTS` in `platform/server-core`
2. The store: migration 170 and its SQL in both databases, held together by the contract tests of `server/testing.ts`
3. The client credentials grant with a secret or a signed assertion, the limits on attempts, the audit of sign-ins (`server/service-accounts.ts`)
4. Consent that names the account and the organization and takes an approval only with both; a grant listed under its organization
5. Grants to a service account and what a subject was given (`modules/authorization`)
6. Admin › Security › App access control with people's apps and service accounts apart (`client/ServiceAccounts.tsx`)

Proves: AGT-24, AGT-25, AGT-26.

Done by others since: a service account as a member of a shared drive (`modules/drive`) and its name in the editors' version history (`modules/office`). Left for others: the organization's name in MCP's server information (`protocols/mcp`).

## K7: Accounts of the workspace's own

Needs: K1, W4. [Decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md), [requirements-accounts.md](../../docs/requirements-accounts.md).

1. The design ([DESIGN.md](DESIGN.md), "Accounts of the workspace's own"), then the contracts in `platform/core/src/accounts.ts` and the ports `Memberships.invitationLink`, `.redeemLink` and `OUTBOUND_MAIL` in `platform/server-core`
2. The credentials: scrypt passwords, TOTP and backup codes, WebAuthn with `node:crypto`; the limits on attempts shared with service accounts
3. The store: migration 175 and its SQL in both databases, held by the contract tests of `server/testing.ts` and of `modules/organization/server/testing.ts`
4. The routes and capabilities (`server/own-accounts.ts`), `WORKSPACE_AUTH=accounts`, the set-up link of `pnpm admin:first` and `apps/api/src/recover-account.ts`; binding to a provider
5. The sign-in page's steps and the link pages (`platform/client-core`), Signing in and security (`client/`), invitation and recovery links in Users (`modules/organization/client`)

Proves: ACT-01 to ACT-05 (`apps/api/src/own-accounts.test.ts`, `tests/own-accounts.spec.ts`).

Left: an organization requiring the second step, sessions listed and ended with a new-device notice, open registration and joining by domain for own accounts; a script `account:recover` in the root package.json for the recovery command.

## K8: The workspace as a sign-in service for other tools

Needs: K1, K7. [Decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md), [requirements-accounts.md](../../docs/requirements-accounts.md) ACC-009.

1. The design ([DESIGN.md](DESIGN.md), "The workspace as a sign-in service for other tools"), then the contracts in `platform/core/src/sign-in-service.ts` and the additions to `ConsentRequestView`
2. The store: migration 183 and its SQL in both databases, held by the contract tests of `server/testing.ts`
3. The provider (`server/openid.ts`): signing keys sealed and rotated, discovery and the JWKS, the ID token and the user's details, RP-initiated logout, the capabilities; the sign-in app's steps in the authorization and token endpoints (`server/apps.ts`)
4. Admin › Apps › Web and mobile apps (`client/SignInApps.tsx`); the consent page's sign-in and the question before signing out (`platform/client-core`)

Proves: ACT-06 (`apps/api/src/sign-in-service.test.ts`, `tests/sign-in-service.spec.ts`).

Left: back-channel logout (EN1); what DESIGN.md lists under Open.

## WA1: The principal kind agent

Needs: W4. [Decision 0032](../../docs/decisions/0032-workspace-agent.md).

1. The port `AGENT_ACCOUNTS` in `platform/server-core`; the account in `server/agents.ts`, kept in `agent_accounts` (migration 179) on both databases, held together by `server/testing.ts`. Done.

Proves: WAT-09 and WAT-26 with `modules/copilot` and `modules/authorization` (`apps/api/src/workspace-agent.test.ts`).

## AP8.2 Chat platform installations

- [x] The HTTP and MCP tests exercise administrator setup, secret rotation and removal. Signed Slack fixtures exercise AGP-AT-09 through HTTP on both database implementations.

## AP8.3 Sending

- [x] Identify the bot at setup and send connector requests through the guarded transport. Retry rate limits in the worker and tell administrators when revocation disables their installation. The [sending tests](../../apps/api/src/chat-platform-sending.test.ts) cover AGP-089 and the credential setup in AGP-091.

## AP9 Feishu through the same installation

- [x] Open an encrypted delivery after verifying it, exchange a stored credential for the platform's bearer before sending, and pass the request to `sent`. The [Feishu API test](../../apps/api/src/chat-platform-feishu.test.ts) covers the three on both databases, and Slack's tests run unchanged.
- [x] Keep an installation's credentials by the ids its connector declares: migration 257 on both databases, a map in `identity.platform.installation.update`, each declared credential's presence in a view, readiness once all are there, and only the refused sending secrets forgotten on revocation. Slack and the fixture platform moved with it.
- [x] Draw one input per declared credential on the Admin page, labelled by platform and field id in English and Chinese, and name Feishu's and Lark's installation ID as the App ID.
- [x] List each platform's declared credentials on its card, with whether each is a secret, and name platforms and a platform's installation id by messages.

## BR4 Microsoft Teams through the same installation

- [x] Read the keys a platform publishes for what it signs (`signingKeys`) through the guarded transport outside any transaction, keep them for the platform for the time the connector names, read them again sooner only when a delivery does not verify with keys older than five minutes, and answer 503 while there are none. `server/chat-platform-keys.test.ts`.
- [x] Name the bot from a credential where the platform has no lookup (`bot`): the credentials are still exchanged once when they are entered, so a refused secret turns the installation off as it does elsewhere, and a hand-entered bot id is refused.
- [x] Hand the installation's id to the connector's manifest, for a platform whose app configuration names it. The [Teams API test](../../apps/api/src/chat-platform-teams.test.ts) covers the three on both databases, and Slack's and Feishu's tests run unchanged.
- [x] Name Teams and its three credentials on the Admin page in English and Chinese.
- [x] The review and the owner's answer of 2026-11-28: for a platform whose speaker is unsigned, ask the speaker's membership before a hand-over and start the agent with `confirmChanges`; send a private reply in two steps and post a neutral notice where the platform refuses it; retry `unavailable`; check `origins` and `exchangeOrigin`; look the installation up before reading keys, wait a minute after a failed reading, read again only for an unknown key; 403 for `"forbidden"`. `apps/api/src/chat-platform-teams.test.ts` and `chat-platform-teams-runs.test.ts` on both databases.
- [x] Item 28: keep an answer that used the person's data for them alone on such a platform, privately and on the task page, with "Post to the conversation" (`identity.platform.task.post`, migration 274); show the asked call's input on the task page; retry identification when the platform is unavailable; refuse an unsigned connector without membership.

## BR5 Google Chat through the same installation

- [x] Take BR4's additions by merging PR #512's branch: keys a platform publishes read and kept by the receiver, a bot named by a credential, a speaker the message does not prove asked for its membership, its agent's changes and open-world reads confirmed by its person, and an answer that used their data kept for them (items 27 and 28), `origins` and `exchangeOrigin`. `server/chat-platform-keys.test.ts`.
- [x] Word the notice of a refused private reply by platform (`identity.platformLink.privateRefused.<platform>`, Google Chat's says to write to the app in a direct message).
- [x] Name Google Chat and its five credentials on the Admin page in English and Chinese.
- [x] AGP-AT-09 for Google Chat over HTTP and MCP on both databases ([the API test](../../apps/api/src/chat-platform-google-chat.test.ts)), and a body forged under a captured token whose change waits for its person's yes and whose answer with Bob's data reaches him alone until he posts it, with the real Copilot ([the runs test](../../apps/api/src/chat-platform-google-chat-runs.test.ts)). Slack's and Feishu's tests run unchanged.

## AP10 DingTalk through the same installation

- [x] Take a signature that covers only its time with the first delivery that carries it, in the receiver's transaction, by its hash: migration 268 on both databases, purged with the deliveries.
- [x] Present the bearer in the header a connector names, identify with the credentials that are no secret and hand `identified` the request, and refuse a manual bot id by the platform's `supports.identify`. The [DingTalk API test](../../apps/api/src/chat-platform-dingtalk.test.ts) covers them on both databases, and Slack's and Feishu's tests run unchanged.
- [x] Name DingTalk's three credentials on the Admin page in English and Chinese.
- [x] After review: take a signature by an id that does not depend on its spelling (contract kit); pin an installation to the platform organization its first verified post names and refuse another (migration 269); refuse a queued request to any other origin than its connector's before adding the bearer (since batch 22, main's `origins` and `exchangeOrigin`).
- [x] After batch 22: give a signature back with the transaction that asks a speaker's membership first, so the transaction with the answer takes it; let a connector say a conversation is the speaker's own (`ownConversation`); word the refused private reply for DingTalk (`identity.platformLink.privateRefused.dingtalk`). DingTalk's HTTP mode declares its speaker unsigned, and [the runs test](../../apps/api/src/chat-platform-dingtalk-runs.test.ts) shows main's mechanism for it on both databases.

## AP8.3 Chat platform setup (AGP-091)

- [x] Contribute Admin › Apps › Chat platforms (since 2026-11-28 Admin › Connections › Chat platforms) with platform support, installation setup, write-only credentials, server state, turn-off and confirmed removal.
- [x] Add [browser scenarios](../../tests/chat-platforms.spec.ts) at 1440×900 and 390×844 using a registry-injected connector and two organizations.
- [x] Verify both setup viewports on the shared Playwright servers with Chrome, on the owner's Mac runner (Chrome, production build, SQLite), 2026-11-27.

## AP8.3 Linking a speaker

- [x] Bind a one-use address to an unlinked speaker, take confirmation from the signed-in session, and expose personal list and removal and administrator listing over HTTP and MCP (AGP-060).
- [x] Resolve two speakers in one conversation independently, record use, and stop hand-over after revocation (first half of AGP-AT-03).
- [x] Send private invitations through the guarded sender after the receipt commits. Exercise single delivery, a failed send and credential redaction in the [link integration test](../../apps/api/src/chat-platform-links.test.ts).
- [x] Run sign-in and consent in Chrome at both viewports, on the owner's Mac runner (Chrome, production build, SQLite), 2026-11-27.

## BR6 Kept connections (BRG-061)

- [x] The receiver as one function the HTTP route and a kept connection both call, with a step in its transaction once a delivery is taken.
- [x] The source of the workers' kept connections for active installations of platforms with `keep`; the connection's state and resume point by its holder (migration 272).
- [x] The connection's state in `installation.list` and in Admin, the event of its change, no address for such a platform.
- [x] Two-step sends (`next`, `pending`) and the connector's Authorization scheme in the sender.
- [x] AGP-AT-09, BAT-09 and BAT-11 for Discord on SQLite and PostgreSQL (`apps/api/src/chat-platform-discord.test.ts`).

## AP8.4 Speaker grants and personal agent runs (AGP-060, AGP-090)

- [x] Offer reply on the installation, with the speaker's chosen duration. Unlinking revokes its grant. A missing or unusable grant prompts the speaker privately (AGP-AT-09).
- [x] Exercise two speakers in one thread, their own task histories and file links opened under each reader's access (AGP-AT-03). Reusable grants cover localized states, edits and answers. Missing models produce a private notice and failures use fixed text.
- [x] Build the signed-in Identity task page and waiting link. Verify owner-only read, answer hand-over and cancellation over HTTP and MCP. [Task page decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7189326225)

- [x] Draw the link page's reply row and primary action with client-core's `ConsentItems` and `ConsentPrimaryAction` from [AP1 #453](https://github.com/dream-num/open-workspace/issues/453).
- [x] One use of `reply` covers the states and answer of its delivery: AP2 passes the root receipt to child send tasks ([#459](https://github.com/dream-num/open-workspace/issues/459)), and `one use of reply covers the states and answer of its admitted delivery` passes on both databases.
- [x] Run the speaker's agent as that person on their own asking, apart from the bot's task (`startOwnRun` in `platform/server-core`, requirements 13.1); release the attempt while the agent waits on its person, bounded by `identity.platform.taskInputHours`; decide the approval on the private page through AP6's `AGENT_RUNS.answer`, which the API composition binds, and follow the same run to its answer in the thread. [The Slack end-to-end test](../../apps/api/src/chat-platform-slack.test.ts) runs it with the real Copilot and the model stand-in on both databases.
- [x] Run the browser scenarios of the link and task pages at both sizes ([link](../../tests/chat-platform-link.spec.ts), [task](../../tests/chat-platform-task.spec.ts)), on the owner's Mac runner (Chrome, production build, SQLite), 2026-11-27.

## AP8.4 Scheduled team work (AGP-012, AGP-061)

- [x] Add, list and remove weekly conversation schedules over HTTP and administrative MCP, scoped to the installation's organization.
- [x] Resolve the designated service account at execution. Exercise local time and daylight-saving transitions, removal, inactive installations and refusal of a personal principal.
- [x] Audit a refused Drive read under the service account and send a localized notice. Retrying the report after the notice was queued preserves the refusal and queues no second notice.
- [x] Store the named folder or shared drive in migration 243. Test the completed local week, distinct additions and edits, the ten newest names, ordinary workspace URLs, overflow and quiet weeks in English and Chinese.
- [x] Pass the [scheduled folder, shared drive, quiet week and source-refusal scenarios](../../apps/api/src/chat-platform-schedules.test.ts) on both databases: the report checks the named source before it lists, and AP2's resource check no longer refuses the listing. One scenario posts through a Slack installation.

## AP1: Grants bound to acts and resources

- [x] Step 1. Store resource-bound grant items and their duration policy. Let people list, narrow or revoke items independently and publish the changes (AGP-020, AGP-021, AGP-023, AGP-032).
- [x] Step 2. Name visible resources in the selected organization and record only the items the person approves, each for a duration the organization permits (AGP-023, AGP-030, AGP-032).
- [x] Step 3. Accept only act and resource pairs in the capability registry and require an audience when a declared action reaches people (AGP-024, AGP-025).
- [x] Step 5. Tell the page of the one item a request for scopes alone would be given and the durations offered for it; record it with the duration the person chose, or connect the app with no item when they untick it, taking back one that stood (AGP-023, AGP-030, AGP-032). The owner confirmed the arrangement on 2026-11-27: ticked by default, with the organization's default duration (requirements, section 13, item 1).

## AP4: My agents

Requirements AGP-003, AGP-040 to AGP-044. The contract is `platform/core/src/agent-activity.ts`; the design is in [DESIGN.md](DESIGN.md), "My agents".

- [x] The audit record names the task, the operation and the grant items of a call, and answers by each (`platform/server-core`, migration 253).
- [x] `identity.agent.list`: the person's own agent and every app, per organization, with items, who granted each, its end and last use, and the rules in effect with their locks.
- [x] `identity.agent.pause` and `.resume`, kept on the agent's account (migration 254), with their events; Copilot holds a paused agent to it.
- [x] `identity.activity.list` by task from the audit record and the tasks, with Copilot's notes through `INSIDE_AGENT_FEED`; `identity.activity.undo` by the undo a capability declares; `identity.serviceaccount.activity.list` for administrators.
- [x] The page in the account menu, with Permissions and Activity, in English and Chinese, at a phone's width; the service account's activity in App access control; the account menu's "Apps with access" and the list on MCP / CLI settings removed.
- [x] Served for the one person of a workspace without accounts (`localAgents`).
- [ ] The browser cases run on the production build (`tests/my-agents.spec.ts`, written in a batch that ran no browser).
- [ ] A waiting step shows its request's present state, once AP3 keeps requests; today it shows the request the refusal named.
- [ ] Recipients and versions on a step, once the modules that send and save note them on their audit records (`noteAudit`).

## AP2.1 Agent admission

- [x] Register the grant service during Identity startup. Record the operation, root task and spent acts so an admitted delivery can send its updates after a retry.

## AP6 mention task credentials

- [x] Share the thread and file grant acts with Automation, preserve first consent across sign-in, and record its grant items once (AGP-083).
- [x] Bind the bearer to its recipient; a remote cancellation is checked by the pipeline against the task's recorded reach under its original grant (AGP-084, AGP-087).
- [x] Bind an admitted agent connector to a task-only client on first use and offer the author's first consent through the shared port (AGP-083).
- [x] Preserve the redeemed bearer across dispatch retries and cap each issued token at the requested subset of the personal grant (AGP-084, CAT-61).
- [x] Issue and revoke through the shared on-use port, redeem once, authenticate the author through the connector, and honor the organization's lifetime (AGP-002, AGP-084).
- [x] Exercise policy, resource access and live grants with an authenticated task principal on SQLite and PostgreSQL.
- [x] Take a task's bearer on capability routes and MCP, where the pipeline holds it to the recorded reach and original grant-item ids (#470): the named file is read, another is refused, a replacement item does not widen the task, and a second member's task reads nothing of a file they cannot see (AGP-AT-07; `apps/api/src/task-credentials.test.ts`, both databases).

## BR2 chat platform connections and targets

The [work package](https://github.com/dream-num/open-workspace/issues/501), on BR1's contracts.

- [x] Contracts: a platform's webhook and an app's conversations as connectors declare them, targets as administrators see them, the reasons a send fails, `identity.platform.target.*` and its event (`platform/core/src/chat-platform-targets.ts`).
- [x] Keep targets on both databases (migration 276) with their addresses and secrets in the secret store.
- [x] Webhooks of Slack, Teams, Google Chat, Discord, Feishu and Lark (`connectors/chat-webhooks`); a Slack channel and a Feishu or Lark group from a link or by name.
- [x] Send test message with reasons in words; sending within each platform's rate.
- [x] Who may send; CHAT_TARGETS for the recipient picker, for a purpose, and its check by id.
- [x] Admin › Connections › Chat platforms: targets beside the installations, in the console's own Connections section (the owner, 2026-11-28).
- [x] From the review: sends queued through `CHAT_TARGETS.send` and checked again when they run; rules only as the lead settled it (made by a manager of the source in the rule audience, sent as the rule); every app conversation read from the platform first (team, Slack Connect, ids); one target per address; the rate on the platform's unit; missing permissions said as such.
- [x] BAT-04 over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/chat-targets.test.ts`); the page's spec `tests/chat-targets.spec.ts`, passed on the owner's Mac runner.
- [ ] A Teams channel, a Google Chat space and a Discord channel through their apps, with BR4 to BR6.

## AX1: Delegation

Needs: AP1, AP2, AP3, WA1. [Design](../../docs/design/agent-host.md), sections 5 and 6; [DESIGN.md](DESIGN.md#agent-delegations-ax1). The [work package](https://github.com/dream-num/open-workspace/issues/1033).

- [x] The store on both databases (migration 335): delegations ended and never removed, one in force per place, role and agent, one hosting or managing agent, bindings of runs and requests.
- [x] `AGENT_DELEGATIONS` and `HOST_ACTS`: appoint, update, end, in force, bind, the rule; who may appoint whose agent; lists held to the registered acts; the ends by time and by the organization's durations.
- [x] The pipeline's rule (`platform/server-core/src/capabilities.ts`): free, ask and never in the appointment's run, the refusal of a role's act without a delegation, the guard, the act's most and the organization's policy at each call, the request bound and read again, the audit's grant id.
- [x] Ended by events: the appointer suspended or removed, the agent paused, the service account disabled, the place's word, the sweep; told at once; kept by the journal of revocations and ended again by a restore.
- [x] HAT-01 to HAT-03 on the port with a stand-in place, over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/agent-delegations.test.ts`).
- [x] My agents: the appointment with its acts and its end, revocable there (`identity.delegation.*`), in English and Chinese, with its browser scenario (`tests/my-agents.spec.ts`).
- [x] The organization's rule on who may have an agent appointed, with its level, in `copilot.policy.explain` (HAT-04; Copilot's `copilot.agentHosts`, `copilot.agentAttends`, `copilot.agentManagesSpaces`).

Proves: HAT-01 to HAT-04 on the port (`apps/api/src/agent-delegations.test.ts`). Meet and speech prove them end to end (MA1, MA3).

Can run beside: MA1, CA1, AX2.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP3 review details and decision history

The [HTTP and MCP scenarios](../../apps/api/src/requests.test.ts) check personal history on both databases. The [calendar scenario](../../apps/api/src/organization-task-owner.test.ts) checks the preview and current task owner.

## X7 agent access

The account menu opens MCP / CLI settings with MCP and command-line setup, copyable client configurations and the person’s revocable app grants. See [the MCP guide](../../docs/guides/mcp.md#connect-a-client).

- [x] [CA9](../../docs/decisions/0115-space-owned-agents.md) Only managers and organization administrators stop a dedicated appointment. Manager turnover leaves the space identity in place.
