# Documentation

Every document of the project, what it answers, and the rules for keeping them. Start here.

## Which document answers what

| Question | Document | Authority |
| --- | --- | --- |
| What must the system do, and how is that checked | [requirements.md](requirements.md), its supplement on Copilot and Sites, [requirements-copilot-sites.md](requirements-copilot-sites.md), the one on languages, formats, time zones and regions, [requirements-globalization.md](requirements-globalization.md), the one on calls, Meet and meeting records, [requirements-rtc-meet.md](requirements-rtc-meet.md), the one on voice input in Copilot and Chat, [requirements-voice-input.md](requirements-voice-input.md), the one on installing, the first run and the first day, [requirements-first-run.md](requirements-first-run.md), the one on accounts of the workspace's own, [requirements-accounts.md](requirements-accounts.md), the one on Chat, [requirements-chat.md](requirements-chat.md), the one on chat platforms, forwarding and their automation, [requirements-chat-bridges.md](requirements-chat-bridges.md), the one on Mail, [requirements-mail.md](requirements-mail.md), the one on to-dos beside the calendar, [requirements-calendar-todos.md](requirements-calendar-todos.md), the one on people and mentions shared by every app, [requirements-people-and-mentions.md](requirements-people-and-mentions.md), the one on the organization's knowledge, [requirements-knowledge.md](requirements-knowledge.md), the one on each person's Workspace Agent, [requirements-workspace-agent.md](requirements-workspace-agent.md), the one on Flows, [requirements-flows.md](requirements-flows.md), the one that makes every app usable by programs and agents, [requirements-agent-friendly.md](requirements-agent-friendly.md), the one on permissions and consent for agents, [requirements-agent-permissions.md](requirements-agent-permissions.md), and the one on the first enterprise release, [requirements-enterprise-release.md](requirements-enterprise-release.md) | The requirements, the owner's. Ids such as `ARC-01` and `AT-01` are quoted everywhere else |
| How is the system built, and where does the code stand | [architecture.md](architecture.md) | The target and the state today. Wrong wherever it disagrees with the requirements |
| How does one part work in detail | [design/](design/) | The detail of one architecture section, target like the architecture. So far: [permissions on files and documents](design/permissions.md), [automation and the standards for agents](design/automation.md), [Copilot](design/copilot.md), [Sites](design/sites.md), [a replaceable interface](design/interface.md), [globalization](design/globalization.md), [clients: phones and native apps](design/clients.md), [several machines](design/cluster.md), [models](design/models.md), [voice input](design/voice-input.md), [the agent as a call participant, and the space agent](design/agent-host.md) |
| What is one part, and what is its plan | The `README.md` in the part's directory, all listed in [AGENTS.md](../AGENTS.md#map) | The plan of that part: what it owns, offers and depends on, and its steps |
| Which Business Plus features have implementation and browser evidence | [Business Plus matrix](parity/business-plus.md) and [its acceptance requirements](requirements-business-plus.md) | The release baseline, verified in `pnpm check` |
| What is built next, and what counts as done | [roadmap.md](roadmap.md) | Work packages and their status, and the one list of what is left to the second phase |
| What has to be in place before and during the work, who provides it, and where every part stands | [preparation.md](preparation.md) | The owner's steps, accounts and services, machines, open decisions |
| What do we use from others, and under which license | [licenses.md](licenses.md) | The inventory, by [decision 0019](decisions/0019-licenses.md); `pnpm check` refuses a license the rule does not allow |
| Why was it done this way | [decisions/](decisions/) | One record per choice that had alternatives. A record is not edited after the fact; a new one supersedes it |
| How does a portal embed a file picker or an editor | [guides/embedding.md](guides/embedding.md) | Session grants, portal integration and saved changes |
| How do I add an app, a server module or a tool | [guides/extending.md](guides/extending.md) | How the code works today |
| How do accounts and signing in work, and how are they set up | [guides/accounts.md](guides/accounts.md) | How the code works today |
| How do I ask my agent for help in a meeting and get the result afterward | [guides/meeting-agent.md](guides/meeting-agent.md) | Microphone opt-in, model setup and private meeting records |
| How does the workspace send its own mail, and how is a domain set up for it | [guides/workspace-mail.md](guides/workspace-mail.md) | How the code works today |
| How does an organization move incoming mail to Stalwart | [guides/mail-cutover.md](guides/mail-cutover.md) | Mail import and DNS cutover |
| How is a server installed, run in a container, watched and moved | [guides/installation.md](guides/installation.md) | How the code works today |
| How is a deployment backed up, restored, watched in its logs and metrics and upgraded | [guides/operations.md](guides/operations.md) | How the code works today |
| What can a program do through MCP | [guides/mcp.md](guides/mcp.md) | How the code works today |
| What does the default client look like and why | [ui/](ui/README.md) | Behavior of the default suite and the measures taken from Google's products |
| How do I work in this repository | [AGENTS.md](../AGENTS.md) | Rules for people and agents. `CLAUDE.md` points to it |
| How do I run it | [README.md](../README.md) | Set-up, commands, settings |

Decisions so far:

| Record | Choice |
| --- | --- |
| [0001](decisions/0001-stack.md) | TypeScript on Node, Fastify, SQL by hand behind repository interfaces, Rust only as an engine |
| [0002](decisions/0002-document-tools.md) | Programs change documents through named inputs; no client code runs on the server |
| [0003](decisions/0003-requirements-baseline.md) | The requirements govern; connectors first; `WORKSPACE_` prefix; English documentation; staged migration |
| [0004](decisions/0004-postgresql.md) | SQLite by default, PostgreSQL as a supported choice at installation |
| [0005](decisions/0005-public-releases-only.md) | Only publicly released packages from the public registry |
| [0006](decisions/0006-chat-and-meet-built-here.md) | Chat and Meet are built here; what is heavy is Rust |
| [0007](decisions/0007-development-license.md) | The Univer development license comes with the repository; a deployment's own stay out of it |
| [0008](decisions/0008-own-module-container.md) | Modules are put together by a small container of the host's own: typed tokens, manifests checked before start, no decorators |
| [0009](decisions/0009-globalization-baseline.md) | Globalization joins the requirements; Univer's 19 languages; format region to Univer as `region`; one resolved time zone, a meeting keeps its own |
| [0010](decisions/0010-postgresql-in-practice.md) | PostgreSQL 15 or later; its transactions take turns under one lock; tests start PostgreSQL themselves; the move copies the workspace's tables |
| [0011](decisions/0011-file-model-is-the-platforms.md) | The file model stays in `platform/core`; only Drive's own routes move to its contracts |
| [0012](decisions/0012-settings-and-secrets.md) | Secrets sealed in the database; Admin changes what the database keeps and shows the deployment's; the organization is the workspace until W4; the first administrator named by address |
| [0013](decisions/0013-clients.md) | Phones through form factors registered like Univer's mobile plugins; native apps in their own repositories on published, versioned protocols; sign-in for apps comes forward |
| [0014](decisions/0014-requirements-in-english.md) | The requirements are in English, under names without a language suffix |
| [0015](decisions/0015-calls-meetings-and-minutes.md) | Calls shared by Chat and Meet; mediasoup from npm in a media process of its own; sherpa-onnx for speech; calls in the native apps; packages R1 to R10 |
| [0016](decisions/0016-heavy-work-optional-and-queued.md) | Heavy work is optional, outside first, and queued: models, media, recording and browsers as services reached by URL; the project's own under `services/`; durable queues with visible waiting |
| [0017](decisions/0017-several-machines.md) | Several machines: one package with roles; PostgreSQL with a standby, an object store and Redis in every cluster; joining by token over npm and systemd; one company's cluster first |
| [0018](decisions/0018-models.md) | Models: one module calls every model, by use; connections, uses and policies in Admin; the Vercel AI SDK inside; three levels; private model servers and an optional local one; translation by language models and machine translation |
| [0019](decisions/0019-licenses.md) | Licenses: nothing that forbids commercial use or is only source-available, Univer apart; no copyleft in the workspace's code or images; checked in `pnpm check`, notices in the build; Valkey, SeaweedFS and an LGPL FFmpeg as defaults |
| [0020](decisions/0020-organizations.md) | Organizations: several per deployment, made by its administrators; the first keeps what the deployment had; joining by verified invitation, verified domain or an open policy; groups |
| [0021](decisions/0021-tasks-events-and-audit.md) | Tasks, the outbox, the audit log and idempotency keys in the workspace database; stores that join the caller's transaction; leases; the worker as a role of the server process; delivery as tasks |
| [0022](decisions/0022-editors-on-collaboration.md) | The editors and tools on the Univer Server SDK's collaboration service; Drive's content following the unit; templates as a unit's first content; rights checked again while a document is open; conversions as queued tasks |
| [0023](decisions/0023-apps-sign-in-with-oauth.md) | Apps and programs sign in with OAuth 2.1 only: PKCE and device codes, self-registration for public clients, organizations that trust or block apps, opaque tokens checked on every call, administration as a scope of its own |
| [0024](decisions/0024-services-per-organization.md) | Each organization turns services on and off as a setting the platform asks everywhere, modules say they are essential, the tool list is paged by name without list-change notifications, administration reaches MCP only where opened, and a task keeps the grant it came through |
| [0025](decisions/0025-voice-input.md) | One voice input for every composer, its engines uses of the models module reached through the server, the device an engine an administrator allows, speaking ends in sending when the person says so; voice messages in Chat with it |
| [0026](decisions/0026-chat-files-and-guests.md) | Every file in Chat is a Drive file, uploads included; a conversation can be granted access that follows its membership; Chat's first release admits the organization's guests, without federation |
| [0027](decisions/0027-mail-providers-and-stalwart.md) | Mail has one contract with four providers from the first phase, Stalwart over JMAP, Gmail, Microsoft 365, IMAP with SMTP; Stalwart's Community edition as a named exception to the license rule, run apart and never shipped inside the workspace; one instance per organization |
| [0028](decisions/0028-every-app-for-programs-and-agents.md) | Every app for programs and agents: each action a capability on HTTP, MCP, the command line and flows, held by a check; each change an event; outside subscribers by CloudEvents signed with Standard Webhooks; callbacks as task events; the command line generated from the catalog; a published TypeScript client |
| [0029](decisions/0029-calendar-and-todos.md) | Calendar and to-dos in the workspace's own database first; to-dos as a module of their own, `todos`, called Tasks in the interface; a due date and a planned time as two fields of one to-do; action items from minutes confirmed by their owner or the organizer; agents take over later in three ways |
| [0030](decisions/0030-people-and-mentions.md) | People and mentions shared by every app: the organization module's directory, the client core's @ picker and person card, `MentionRef` in the core, told once through notifications; a mention grants nothing |
| [0031](decisions/0031-knowledge.md) | Knowledge: a module `knowledge` with one content index, a graph with provenance and a core ontology modules extend, in the workspace's database (FTS5 and sqlite-vec, `tsvector` and pgvector), words cut by `Intl.Segmenter`, access decided at query time |
| [0032](decisions/0032-workspace-agent.md) | The Workspace Agent in the Copilot module: one per person, named and with a face, an account of the kind `agent` bound to its person, proactive by default, three autonomy levels the organization can override, cheap when idle |
| [0033](decisions/0033-flows-and-the-agent.md) | Flows and the agent: flows stay data; the agent can be a flow's starter and a step, proposes flows and answers approvals by rule; load kept down by woken runs, rules first, work done once per organization, conversations first |
| [0034](decisions/0034-flows.md) | Flows: an app after Google Workspace Studio; a flowchart drawn from a definition, edited by insertion and verified before it runs; the workspace's own durable engine with Temporal's semantics; n8n's code not used for its license |
| [0035](decisions/0035-ways-in-for-agents.md) | Ways in for agents: MCP for every agent, the command line for agents with a shell; toolsets, server instructions and skills; errors with a hint, `retryable` and sign-in as 401; results cut with a cursor; after Univer Workspace's `uvw` and MCP server |
| [0036](decisions/0036-flows-in-open-workflow.md) | A flow is an Open Workflow DSL 1.0 document (the CNCF's specification, formerly Serverless Workflow): capabilities as functions of a catalog, Check if as `switch`, approvals as `listen`, the agent starter from standard tasks; jq expressions; import and export are the file |
| [0037](decisions/0037-live-channel.md) | The live channel: a WebSocket server of the platform's own; events confirmed after commit by a transaction of the outbox that waits its turn; replay from the outbox within 1,000 events, else a reset; access asked for every event |
| [0038](decisions/0038-outside-subscriptions.md) | Outside subscriptions: the host's capabilities, owned by an app's grant or an administrator; a task per delivery on the queue `events.outside`; access asked as the owner before each attempt; retries over a day and a half, then paused; public https addresses only, against server-side request forgery; callbacks as subscriptions made before their task; a cursor over what the organization keeps |
| [0039](decisions/0039-controlled-chat-search.md) | Workspace owns Chat search and its history grants, with Matrix/Tuwunel behind a private origin and a controlled SDK ingress |
| [0040](decisions/0040-team-drive-ownership.md) | Team Drive ownership follows the catalog ancestry, with stable file IDs and atomic transfer to a personal owner when moving out |
| [0041](decisions/0041-agent-runtime-pi.md) | The agent runtime is pi-agent-core, behind `AgentProvider`, with every model call through the models module and capabilities as its only tools |
| [0042](decisions/0042-agent-permissions.md) | What an agent may do is set at four levels, the deployment, the organization, a group and the person, each above the next, and the strictest rule wins |
| [0043](decisions/0043-agent-faces-and-names.md) | The agents' faces are robots and creatures drawn from CC0 styles with a seed of their own; their names come from lists per language; the faces superseded by 0058 |
| [0044](decisions/0044-protected-files-in-approved-browsers.md) | Protected files open only in approved browsers, bound by DBSC or a page key verified again with WebAuthn; nothing else reaches them at first |
| [0045](decisions/0045-restore-keeps-revocations.md) | A restore starts held, invalidates every session, and applies again the revocations a journal outside the machine kept |
| [0046](decisions/0046-old-mail-brought-in-with-vandelay.md) | Old mail is brought in with Vandelay, run apart beside Stalwart, behind a task of the mail module that owns its access, progress and checks |
| [0047](decisions/0047-authorization-reads-in-file-transactions.md) | A file move checks current permissions in the same transaction as its placement, with authorization reads limited to the participating repositories |
| [0048](decisions/0048-shared-drive-naming.md) | Drive and Admin call the organization-owned storage Shared drives, keeping existing catalog and route identifiers |
| [0049](decisions/0049-chat-page-reads-through-the-service.md) | The Chat page reads and writes through the Chat service, and `matrix-js-sdk` runs in the provider on the server; proposed, open for the owner |
| [0050](decisions/0050-flows-expressions-and-checks.md) | Flows shares its expression interpreter and checks capability calls before activation |
| [0051](decisions/0051-ag-ui-as-an-optional-adapter.md) | Copilot shows a run in its own events; AG-UI is an adapter beside them, and apps describe their surface in the core |
| [0052](decisions/0052-notifications-rendered-per-reader.md) | A notification is kept as a message id with typed parameters and rendered for whoever reads it; told once by a business key; two ways in, listened events and a port; push providers on Node's own HTTP and crypto, credentials as secret settings, a device bound to its app's grant |
| [0053](decisions/0053-automatic-translation-and-dedicated-services.md) | Chat translates automatically for the reader who turned it on, as Google's does: one setting at three levels, off by default; the action on one message stays, and neither shows without a translator; a service that belongs to one feature, as a machine translation service does, is configured with that feature and still called through `models` |
| [0054](decisions/0054-ai-features-are-turned-on.md) | Configuring a model turns nothing on: each AI feature is off until an administrator turns it on and confirms its model; a kind's default is a proposal; the quick set-up is a shortcut through the same list; a deployment keeps what it uses |
| [0055](decisions/0055-connections-to-outside-services.md) | Connections to outside services are personal or the organization's, with MCP servers as the general connector; administrators approve connectors by audience; a tool is a write unless it says it only reads; flows, Copilot and the agent use them, each person through their own |
| [0056](decisions/0056-service-accounts-and-consent.md) | One endpoint, two kinds of caller: a person through an app, or a service account an organization's administrators make, with only the access it is given; consent names the account and the organization; nothing reads across organizations |
| [0057](decisions/0057-first-run-led-by-the-agent.md) | The first run follows what was installed and is led by the agent: a model kept once it answered, the agent met in conversation, set-up it can help with, a first day that shows by doing; nothing on by passing a page |
| [0058](decisions/0058-the-agents-face-is-gaze-and-alive.md) | Every agent has one living face, the CC0 style Gaze drawn from its seed and moved by an MIT motion engine; a still twin where nothing can move; adjusting it is in 0060; the style and the engine superseded by 0061 |
| [0059](decisions/0059-accounts-of-the-workspaces-own.md) | The workspace keeps accounts of its own in the identity module: passkeys first, a password as the other way, invited by default, recovery without a mail server; later it signs people in for other tools |
| [0060](decisions/0060-the-agents-face-can-be-adjusted.md) | A person adjusts their agent's face within the one style: shape, color, eyes, a draw at random, a reset; no upload and no other style; what is adjusted is named anew in 0061 |
| [0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md) | An agent's face is an object with eyes, drawn and moved by the MIT package Open Bot Avatar: a set of shapes, two colors, six states and a mood, a still twin drawn on the server; DiceBear and the motion engine are not added |
| [0062](decisions/0062-phone-layouts-follow-the-design-standard.md) | On a phone the default client follows the design standard, the tokens and Material Design 3 for compact windows, held by the end-to-end tests; Google's phone page is compared only where one exists |
| [0063](decisions/0063-voice-listening-states-follow-the-design-standard.md) | The voice input's idle state is compared with Google Docs and Chat; its listening states follow the design standard and are held by tests |
| [0064](decisions/0064-load-figures-wait-for-the-second-phase.md) | Chat's load test (CAT-27) and Knowledge's ten million passages (KNO-050) are measured, missed on the reference runner, and left to the second phase with what they need |
| [0065](decisions/0065-the-second-phase-has-one-list.md) | What is left to the second phase is kept in one list in the roadmap; shared storage's run on a cloud store joins it, and N1 is done without it |
| [0067](decisions/0067-postgresql-locks-per-store.md) | PostgreSQL's transactions take turns by the stores they touch, two releases never overlap, and the outbox's readers wait behind events still being published |
| [0068](decisions/0068-chat-locks-per-organization-taken-at-start.md) | Chat's transactions take turns by organization; every lock, an organization's too, is taken when a transaction begins, in one fixed order, and a statement that reaches an organization its transaction did not name is refused |
| [0069](decisions/0069-agent-delegation-and-confirmations.md) | Agents act by grants bound to acts and resources kept by the server; an organization's agent passes two checks; confirmed acts are fingerprinted; refusals keep their codes and say the way out; "My agents" belongs to identity; agent changes to a document can require review |
| [0070](decisions/0070-outside-agents-and-tools-in-places.md) | Outside agents (over A2A) and outside tools (over MCP) are connectors in one registry, admitted by the organization and granted by each person; a mention is one task with a credential of its own; each outside chat platform is a connector behind one interface, the workspace's Chat first and Slack next |
| [0071](decisions/0071-chat-bridges.md) | Forwarding, conversation rules and sync to Slack, Teams, Google Chat, Discord and Feishu share one set of targets and one recipient picker; Me is a conversation with oneself; encrypted conversations stay inside; outside authors have no accounts; connections a platform needs open are kept by the workers |

## Rules

1. **English.** Every document is in English, the requirements included ([decision 0014](decisions/0014-requirements-in-english.md)). Their wording is still the owner's: a translation changes no meaning, and a change of content is a new version from the owner. No document is kept in a second language beside its English one, and examples in a document are English too; the rule for code and translations is in [AGENTS.md](../AGENTS.md#rules).
2. **One fact, one place.** A fact is written in the document that owns it and linked from the others. The table above says who owns what. A guide does not restate the architecture; the architecture does not restate a guide's steps.
3. **Target and today are told apart.** The architecture describes the target and marks what exists under "Today". A design says in its status line what of it is built. Guides describe only what runs. Nothing describes a plan as if it were built.
4. **Requirements are quoted by id.** A section, a work package or a test that implements a requirement names it.
5. **Documents change with the code.** A change that makes a document wrong fixes the document in the same commit. A new module or app updates the guide that lists them; a structural change updates the architecture's "Today" and its coverage table.
6. **Decisions are records.** Add `decisions/NNNN-short-name.md` with context, decision and consequences. Do not rewrite an old record: write a new one and mark the old one superseded in its status line.
7. **Links are checked.** `pnpm check` verifies that relative links in every document resolve.
8. **Measures come from the product measured.** A number in [ui/](ui/README.md) was read from the Google product it names. One that was not measured says so.

## Where a new document goes

| It is | It goes to |
| --- | --- |
| A requirement | Not here: the requirements are changed by their owner, and the new version replaces the file |
| A structure, a contract, a boundary | A section of [architecture.md](architecture.md) |
| The detail of one section, when it would outgrow it | `design/`, linked from the section and naming the requirements it answers |
| A how-to for something that runs | `guides/` |
| A reference for the default client | `ui/` |
| A choice between alternatives | `decisions/` |
| A plan or a status | [roadmap.md](roadmap.md) |
