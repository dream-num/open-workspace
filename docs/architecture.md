# Open Workspace architecture

Status: accepted as the target, 2026-11-20. The code does not match all of it yet; every section says where the code stands today, and [section 20](#20-migration) gives the order in which it gets there.

Open Workspace is a workspace platform that modules plug into. The first set of modules is a file manager (Drive), the Office editors built on Univer, and access for AI agents. Mail, chat, contacts, calendar and meetings are modules of the same kind and are not needed for the first set to work. So are the workspace's own Copilot and Sites.

**What this document is.** [requirements.md](requirements.md) says what the system must do. Each requirement there has an id, such as `ARC-01`, a priority (P0, P1, P2) and acceptance scenarios (`AT-01` to `AT-50`). A supplement, [requirements-copilot-sites.md](requirements-copilot-sites.md), adds two modules with the ids `SUP`, `COP` and `SITE` and the scenarios `SAT-01` to `SAT-18`. A second, [requirements-globalization.md](requirements-globalization.md), covers languages, formats, time zones and regions with the ids `GLB-001` to `GLB-060` and the scenarios `GAT-01` to `GAT-32`, adjusted by [decision 0009](decisions/0009-globalization-baseline.md). A third, [requirements-rtc-meet.md](requirements-rtc-meet.md), covers calls in Chat, Meet, recording, transcription and minutes with the ids `RTC-001` to `RTC-060` and the scenarios `RAT-01` to `RAT-36`. A fourth, [requirements-voice-input.md](requirements-voice-input.md), covers voice input in Copilot and Chat with the ids `VOI-001` to `VOI-054` and the scenarios `VAT-01` to `VAT-18`. A fifth, [requirements-chat.md](requirements-chat.md), covers Chat: threads, unread, files, guests, apps and agent tasks from a thread, with the ids `CHAT-001` to `CHAT-128` and the scenarios `CAT-01` to `CAT-66`. A sixth, [requirements-mail.md](requirements-mail.md), covers Mail with the ids `MAIL-001` to `MAIL-094` and the scenarios `MAT-01` to `MAT-22`. A seventh, [requirements-agent-friendly.md](requirements-agent-friendly.md), makes every app usable by programs and agents, with the ids `AGF-001` to `AGF-015` and the scenarios `AGT-01` to `AGT-11`. An eighth, [requirements-calendar-todos.md](requirements-calendar-todos.md), adds to-dos beside the calendar, from people, agents and meeting minutes, with the ids `CAL-001` to `CAL-053` and the scenarios `LAT-01` to `LAT-22`. A ninth, [requirements-people-and-mentions.md](requirements-people-and-mentions.md), makes finding, showing and mentioning people a capability every app shares, with the ids `PEO-001` to `PEO-052` and the scenarios `PAT-01` to `PAT-09`. A tenth, [requirements-knowledge.md](requirements-knowledge.md), turns the workspace's content into the organization's knowledge for people and agents, with the ids `KNO-001` to `KNO-053` and the scenarios `KAT-01` to `KAT-10`. An eleventh, [requirements-workspace-agent.md](requirements-workspace-agent.md), gives each person an agent of their own that also works without being asked, with the ids `WSA-001` to `WSA-057` and the scenarios `WAT-01` to `WAT-21`. A twelfth, [requirements-flows.md](requirements-flows.md), gives automation its app, after Google Workspace Studio, with the ids `FLW-001` to `FLW-053` and the scenarios `FAT-01` to `FAT-12`. All thirteen are in English ([decision 0014](decisions/0014-requirements-in-english.md)). This document says how the system is built to meet them: its parts, their contracts, where data lives, and which choices were made. Section headings name the requirements they answer. Where the two documents disagree, the requirements win and this document is wrong. The choices that had alternatives are recorded in [decisions/](decisions/).

## 1. Scope and product modes

*Answers MOD-01 to MOD-06.*

The platform has three ways of being used, and they share one backend:

| Mode | What the customer gets | State today |
| --- | --- | --- |
| Standalone workspace | The default client: accounts, Drive, the editors, sharing, agent access | Drive and seven editors work for one person per account, in organizations people join and switch between. No sharing |
| Embedded | A file picker and an editor inside the customer's own portal, without the workspace's home page | Not built |
| Extended | The default client with a company's own navigation entries, file actions and rules | Extension is at build time only: an app manifest in the page, a module in the server |

Five things are configured independently of each other (MOD-04): where identities come from, where members come from, where files come from, which interface people use, and which business extensions are installed. A link between a business object and a file is a reference and grants nothing (MOD-05).

The smallest host starts without Office and without Drive (MOD-06). It has module management, execution identity, the authorization entry, the capability registry and audit. Everything else is a module that declares what it depends on.

**The default client follows Google Workspace's layout.** Its menus, toolbars and measures are taken from the corresponding Google product, and what the SDK cannot do is shown disabled with the reason. This is a rule of the default client, kept in [ui/](ui/). It is not a rule of the platform: the interface is replaceable, and the backend never assumes it.

**Direction for the modules beyond the first set** ([decision 0003](decisions/0003-requirements-baseline.md), [decision 0006](decisions/0006-chat-and-meet-built-here.md), [decision 0027](decisions/0027-mail-providers-and-stalwart.md), [decision 0029](decisions/0029-calendar-and-todos.md)): Chat and Meet are built by this project, with what is heavy in them as Rust engines. Mail has one contract with four providers from its first phase: a self-hosted Stalwart instance for each organization, reached over JMAP and run apart as a named exception to the license rule, and the mailboxes a company already has at Gmail, Microsoft 365 or any IMAP and SMTP server. The calendar keeps calendars, events and to-dos in the workspace's own database first, with to-dos as a module of their own (`todos`) that Meet's minutes, Chat, Copilot and flows fill too; CalDAV and the calendars of Google and Microsoft follow as providers. Contacts get their contract first and connect to services a customer already has. An image editor and a video editor are ordinary modules that register resource types and openers.

## 2. Principles

1. **One contract layer.** What two parts say to each other is a published, versioned, serializable contract with a runtime schema. Nobody imports another part's internals.
2. **A module owns its data.** Its tables, its migrations, its repository. Other modules reach it through its public service interface.
3. **One way in for every caller.** The web client, the HTTP API, the CLI, MCP clients and background jobs run the same business implementation through the same validation, authorization and audit.
4. **Seeing is not being allowed.** Which capabilities a caller can discover and which resources a call may touch are decided separately, and the second is decided at the time of the call.
5. **One authority per fact.** For each resource it is stated who is the authority for its identity, its content version and its permissions. Caches and copies never override the authority's refusal.
6. **States are explainable.** Missing, unsupported, not enabled, not configured, not authorized and temporarily unavailable are different answers. Saved, written back and applied are different states. Nothing reports a vague success.
7. **Code is trusted or it is outside.** Code in the server process is installed by whoever runs the deployment. Anything a tenant brings runs somewhere else and uses the public API.
8. **Heavy work is optional, outside first, and queued.** A model, a media engine, a recorder or a headless browser is a service reached by URL: an outside one by default, or an optional service of this project that the main install never carries. Heavy work runs as tasks in queues that a person can watch wait ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)).
9. **Every app is for people, programs and agents alike.** What a person can do in an app is a capability served over HTTP, MCP, the command line and flows; whatever changes is an event that flows and outside programs can follow, by signed webhooks; long work answers with a task that can be awaited or called back. A feature without them is not finished ([decision 0028](decisions/0028-every-app-for-programs-and-agents.md)).

## 3. System overview

*Answers ARC-01, ARC-04, ARC-05.*

```mermaid
flowchart TB
    subgraph Callers
        Web["Default web client"]
        Host["Customer portal (embedded)"]
        CLI["CLI"]
        Agent["MCP clients, agents"]
        Jobs["Automations, scheduled jobs"]
    end
    subgraph Adapters["Protocol adapters"]
        HTTP["HTTP API (OpenAPI)"]
        MCP["MCP endpoint"]
        Collab["Collaboration protocol"]
    end
    Pipeline["Execution pipeline: context, availability, input, target resources, authorization, idempotency, handler, audit, events"]
    subgraph Modules
        Platform["Identity · Organization · Authorization · Admin and configuration · Automation · Audit"]
        Suite["Drive · Office"]
        Others["Copilot and the Workspace Agent · Knowledge · Sites · Mail · Chat · Contacts · Calendar and to-dos · Meet · Media editors"]
    end
    Providers["Providers: identity, blob storage, external drives, models, workflow backend"]
    Stores["Database · blob store · secret store"]
    Web --> HTTP
    Web --> Collab
    Host --> HTTP
    Host --> Collab
    CLI --> HTTP
    Agent --> MCP
    Jobs --> Pipeline
    HTTP --> Pipeline
    MCP --> Pipeline
    Collab --> Suite
    Pipeline --> Modules
    Modules --> Providers
    Modules --> Stores
```

The server is a modular monolith. Module boundaries and process boundaries are separate questions: one codebase runs as three kinds of process, and a small deployment runs them as one. On several machines each runs the roles it was given, behind a load balancer, sharing PostgreSQL, an object store and a bus of the Redis protocol, Valkey by default ([section 26](#26-several-machines)).

| Process | Does | Scales by |
| --- | --- | --- |
| API | HTTP API, MCP endpoint, the execution pipeline | Stateless instances |
| Collaboration | Document sessions, operation order, persistence of operations | Routing by document (DOC-06, P1) |
| Worker | The queues: import and export, covers, calls to speech and model services, event delivery, long tasks | Queue consumers |
| Media, optional | The media of calls: mediasoup workers, Routers, transports, behind an internal RPC; a service of its own under `services/media` ([section 25](#25-calls-meetings-and-their-records)) | Rooms placed on nodes and workers |
| Recorder, optional | Recording tracks of calls through a controlled RTP exit, with FFmpeg; `services/recorder` | Recording tasks |
| Speech and models, optional | Speech recognition on sherpa-onnx (`services/speech`) and language models on node-llama-cpp (`services/llm`), each behind an OpenAI-compatible API, private connections of the models module ([section 27](#27-models)) | Requests from the connection's queue |

High-frequency editing operations travel over the collaboration protocol and are not turned into HTTP requests. They obey the same content rules and the same authorization (ARC-04).

One business operation can be followed through its request, resource, task, application and audit record by shared ids (ARC-05).

**Today.** Fastify serves HTTP, MCP and the Univer Server SDK endpoints. A worker runs beside the API by default. A deployment can start separate workers with `WORKSPACE_WORKER=only` and set its API to `off`. The workers share database-backed queues and recover work after a lease expires (W7, W14). The exchange queue converts files. The optional [cover service](../services/covers/README.md) receives a saved Office snapshot from the API and returns a PNG. A deployment without it shows file icons. The `office-headless` queue runs tools in the SDK's Node runtime. The task stores its document result in a private checkpoint and rechecks the original caller's file access when returning it.

## 4. Repository layout

*Answers MONO-01 to MONO-03, CORE-03.*

One repository, managed as a pnpm workspace. Packages hold contracts and implementations; apps hold the entry points that put them together. A package, a deployed process and an installation in a tenant are three different things, and a package does not imply a service. The directories are grouped by who works on them: a module's contracts, server and client sit together under `modules/<domain>/`, so that one directory is one unit of work and of ownership. Every part has a README with its plan, and [AGENTS.md](../AGENTS.md) is the map.

| Target | Holds | Today |
| --- | --- | --- |
| `platform/core` | Ids, `ResourceRef`, `ExecutionContext`, capability, event, configuration and admin contribution models, standard errors, versioning rules. No database, no HTTP framework, no browser | `platform/core/src/`: routes and wire types, the file model and its rules, `ResourceRef`, `ExecutionContext`, the error set, capability definitions, event definitions and their envelope, settings' definitions |
| `platform/client-core` | API client, contribution points, state sync, how capabilities are shown | `platform/client-core/src`, which still holds the default client's own pages |
| `platform/server-core` | DI container, module lifecycle, registries, the execution pipeline, outbox | `platform/server-core/src`: settings and secrets, the identity seam, manifests, their checks and tokens, the host, the capability registry and pipeline |
| `modules/<domain>/contracts` | A domain's public models, service interfaces, capability and event definitions | Mixed into `platform/core/src/` |
| `modules/<domain>/server`, `modules/<domain>/client` | The domain's implementation and optional interface | In place for Drive, Office and identity. The contracts are not separate yet |
| `protocols/*`, `connectors/*` | HTTP, MCP and AG-UI adapters; providers for outside systems | `protocols/http` and `protocols/mcp`: capabilities over HTTP and as MCP tools; `protocols/ag-ui`: Copilot's runs as AG-UI 1.0 |
| `platform/intl` | Messages, language negotiation, formats, time with an injectable clock, graphemes and collation, on both sides ([section 23](#23-globalization)) | `platform/intl/src`: negotiation, the context, formatters |
| `platform/database` | Both databases, all SQL, the migrations | `platform/database/src`: each module's schema steps for both databases, `sqlite/` and `postgres/` |
| `engines/*` | Rust engines behind TypeScript interfaces | None |
| `services/*` | Optional heavy services, each with its own package.json, lockfile and container image outside the main install, reached by URL and replaceable by an outside service ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)) | None. Planned: `media`, `recorder`, `speech` |
| `interfaces/*` | Interface packs: tokens, skin, arrangement and frames | One interface, in `platform/client-core/src` and the apps' stylesheets |
| `apps/web`, `apps/api`, `apps/collab`, `apps/worker`, `apps/cli` | Default composition, environment, start-up | `apps/web/src/main.tsx` with the apps listed in `apps/web/src/apps/modules.ts`, and `apps/api/src/server.ts` with `main.ts` and the modules listed in `apps/api/src/modules.ts`; both lists are written from the packages' `openWorkspace` fields |

Rules, checked in CI (MONO-03):

- Core never depends on a domain. A client package never depends on a server package.
- A module never imports another module's repository or internals, and there are no cycles.
- An app entry may depend on whatever it puts together.

**Today.** Every part with code is a workspace package: the core, the client core, the server core, the database layer, the HTTP and MCP adapters, the client and server sides of Drive and Office, the server side of identity, and the two entries. Each declares its dependencies on the others and lists what it exports, and `scripts/boundaries.mjs`, which `pnpm check` runs, checks the declarations against the rules above, finds cycles, and checks every import against the declarations and the exports. Contracts are not yet packages of their own: the core still holds the wire types of every module. The file model is the platform's and stays in the core ([decision 0011](decisions/0011-file-model-is-the-platforms.md)). Third-party dependencies are declared in the root `package.json`, so that every package uses the same copy of Univer.

**Outside repositories** (MONO-02) build against a versioned module SDK and a contract test kit. Neither exists yet.

## 5. Core contracts

*Answers CORE-01, CORE-02, CORE-04, CAP-05.*

Core defines only what every module shares. `DriveFile`, `MailMessage` and each domain's configuration schema belong to that domain's contracts package; the global catalog collects definitions without core importing the domains.

| Model | Carries |
| --- | --- |
| Ids | `workspaceId`, `userId`, `resourceId`, `documentId`, `revisionId`, `taskId`, `requestId`. Opaque strings |
| `ResourceRef` | Workspace, resource type, stable id; for an outside source also the connection and the source's own id |
| `ExecutionContext` | Workspace, the actor, whom the actor acts for, the client application, the delegation, request and task ids |
| `CapabilityDefinition` | See [section 7](#7-capabilities-and-the-execution-pipeline) |
| `EventEnvelope` | CloudEvents attributes plus workspace, module, resource, version, execution identity, correlation and causation ids |
| Configuration models | See [section 12](#12-configuration-environment-and-admin) |
| Standard errors | `invalid_input`, `unauthenticated`, `forbidden`, `not_found`, `conflict`, `precondition_failed`, `unsupported`, `not_enabled`, `not_configured`, `unavailable`, `rate_limited`, `internal` |
| Shared result shapes | Pagination by cursor, conditional write by base revision, task handle with status and cancellation |

Contracts are serializable and carry a runtime schema, not only a TypeScript interface. The schema language is JSON Schema: it is what Fastify validates with, what OpenAPI is generated from and what MCP tool inputs already are. How schemas are authored so that types follow from them is an open parameter ([section 21](#21-decisions-and-open-parameters)).

The workspace's core and Univer's own core are different things (CORE-04). Univer has its own DI and plugin system inside the Office module. No other module and no API process is made to load editor interface code.

**Today.** `platform/core/src/api.ts` holds the routes and wire types, and `platform/core/src/files.ts` holds the file model with its rules as pure functions (`planCreate`, `planUpdate`, `planSave` and others), used by the page's browser store and by the server alike. `ResourceRef`, `ExecutionContext`, the error set and `CapabilityDefinition` are in `platform/core/src` as TypeScript types (W2). The inputs and outputs of capabilities are hand-written JSON Schema, and the tests check every output against its schema; the page's routes have their own hand-written schemas on Fastify. The models themselves have no runtime schema yet, and nothing derives types from schemas. The page's routes still answer refusals as HTTP statuses with a message; capabilities answer with the error codes.

## 6. Server composition

*Answers DI-01 to DI-04, EXT-03, EXT-11.*

**Modules.** A module is described by a manifest: id, version, the platform API version it was built for, required and optional dependencies, the services it exports, its capabilities, resource types, configuration and environment definitions, admin contributions, events, migrations and lifecycle hooks. The platform checks manifests at start: duplicate ids, missing dependencies, incompatible versions and cycles stop the process with the reason.

**Dependency injection.** A public service is an interface plus an injection token, both defined in the domain's contracts package. The implementation is private to the module. The process's entry file binds tokens to implementations explicitly; nothing is matched by name. Providers are visible inside their module unless exported. Dependencies arrive through constructors or factory arguments; business code does not look services up in a global container. Each process has its own container, and a singleton lives only in its process (DI-04).

**Execution context is passed, never stored.** A singleton holds no current user and no current workspace. Every call and every task carries its `ExecutionContext`, built from a verified session. A long task checks identity and authorization again when it resumes (DI-03).

**Installing and enabling are different** (EXT-11). Whoever runs the deployment decides which trusted code is loaded into the process. An organization's administrator decides, within that, what is enabled, configured and authorized for the organization. A change that needs a restart says so.

**Today.** A module is a `ServerModule`: a manifest (id, version, the `PLATFORM_API` it was built for, the tokens it requires, uses when present and provides) and `start(context, services)`, which returns its capabilities, status, notes and `close` ([platform/server-core/src/module.ts](../platform/server-core/src/module.ts)). A token is a typed key with a description; nothing is matched by name. A module's package says in its `openWorkspace` field that it is there, and `pnpm modules` writes the list of installed modules (`apps/api/src/modules.ts`, which is not committed) from those fields, so adding a module edits no central list. [apps/api/src/server.ts](../apps/api/src/server.ts) binds what no module provides: the repositories and the Univer Server SDK's storage that the chosen database answers, and who is asking when there are no accounts. The host ([platform/server-core/src/host.ts](../platform/server-core/src/host.ts)) checks every manifest before anything starts (two modules with one id, another contract version, a token nobody provides or two provide, modules that need each other in a circle) and stops with every reason at once; then it starts the modules in the order their needs give, hands each only the services its manifest names, and closes them in reverse, also when one fails to start. The container is the host's own, about 120 lines without decorators ([decision 0008](decisions/0008-own-module-container.md)). `WORKSPACE_MODULES` chooses which installed modules a deployment loads, and `none` leaves the host alone with who is asking, the catalog and the server's status (AT-25). A manifest also declares the module's settings (W6) and the kinds of event it publishes; before the host starts anything, the server checks every installed module's manifest, loaded or not, for names outside the module's own and for events declared wrongly or twice ([manifest.ts](../platform/server-core/src/manifest.ts)). A module whose place is made and which is not built yet has `state: "planned"`: it is listed and never started, and a deployment cannot load it; the thirteen modules of the plan without code are such places, made by `pnpm new:module`. Each organization turns the loaded modules on and off for its people (W9, EXT-11, [decision 0024](decisions/0024-services-per-organization.md)): the registry, the queues, the events and every module's own guard ask which are off, through a context the host makes for each module (`allow` and `isOn`), and a module that every other stands on says so in its manifest (`essential`). Not yet: services visible only inside their module beyond what a manifest names, admin contributions in the manifest. A module's tables are numbered steps in `platform/database/src/schema/<module>.ts`, with each database's statement side by side (D1).

## 7. Capabilities and the execution pipeline

*Answers CAP-01 to CAP-06, ARC-04, AG-01, MCP-05, MCP-06.*

A capability is something a module offers to the outside: a command, a query, or an event. Modules contribute them explicitly. Internal classes, methods and editor commands are never published automatically.

```ts
interface CapabilityDefinition {
  id: string;                    // "drive.file.list": module namespace, stable
  version: number;
  module: string;
  kind: "query" | "command";
  description: string;           // written for a model and for a person
  input: JsonSchema;
  output: JsonSchema;
  channels: ("http" | "mcp" | "cli" | "automation")[];
  requires: { scopes: string[]; actions: string[] };   // what the caller must be allowed to do
  effect: "none" | "write" | "external" | "destructive";
  execution: "inline" | "task";
  idempotent: boolean;
}
```

One definition has one implementation. The protocol adapters wrap it: an HTTP route, an MCP tool, a CLI command, a workflow action. They may answer in different envelopes; the meaning is the same.

Every call goes through the same stages:

1. Build the execution context from the verified session or token.
2. Check availability: is the module installed, enabled for this workspace, configured and ready. Each failure has its own state (CAP-06).
3. Validate the input against the schema.
4. Resolve the resources the input points at into `ResourceRef`s.
5. Ask the authorization service about each of them, for the capability's actions.
6. Apply idempotency for commands that declare it.
7. Run the handler.
8. Write the audit record and the outbox event in the handler's transaction.

The registry checks ids, schemas, versions and dependencies and builds the global catalog. Adding a module that follows the rules needs no edit to a central tool list or a workflow switch (CAP-03). The catalog a caller sees depends on the workspace's installations, their readiness, the client's authorization and the organization's policy (CAP-04).

**MCP names.** A capability id uses dots. Its MCP tool name is the id with dots replaced by underscores, `drive_file_list`, because some clients accept only letters, digits, underscores and dashes in tool names.

**Today.** The registry and the pipeline are built ([platform/server-core/src/capabilities.ts](../platform/server-core/src/capabilities.ts)), with the models in `platform/core`: `CapabilityDefinition`, `Availability`, `ExecutionContext`, `ResourceRef` and the standard errors. A module contributes capabilities when it starts; the registry checks ids, the module prefix, versions, channels and that the schemas compile, and the server does not start when one breaks a rule. The pipeline runs stages 1 to 5 and 7: the context, the channel, the scopes, availability with its reason, the input against its schema, the resources handed to an authorization hook that today allows what the scopes allow, and the implementation. In the tests every output is checked against its schema. A command called with an idempotency key (`Idempotency-Key` over HTTP) runs once and answers the same again for a day; every command and every refusal is recorded in the audit log ([decision 0021](decisions/0021-tasks-events-and-audit.md)). Capabilities come from the host (the server's status, its modules, the caller's tasks), Drive, Office, Admin, the organization and automation. HTTP serves them at `/workspace-api/capabilities` with OpenAPI, MCP as tools named by the rule, automation as steps of flows, and a tool that cannot run now is not offered. A module the caller's organization turned off has its capabilities in the catalog as `not_enabled` and refused (CAP-04). Administrative capabilities (`administrative`) reach MCP only where the organization opened administration to apps (ADM-06). A capability declared `execution: "task"` is checked and then handed to the queues, and its task runs it through the way it was asked; the command line calls the capabilities over HTTP as an app (W9). The page's own routes are not capabilities yet: they share the modules' functions with them and move onto the pipeline with W5, when each must name its resources.

## 8. Identity, organizations and authorization

*Answers ID-01 to ID-07, AUTH-01 to AUTH-13.*

**Three separate things.** A `User` is an account. A `Membership` is that account's standing in one workspace (organization): role, state, where it came from. A `Grant` gives a subject a role or actions on a resource. One account can be a member of several workspaces, and each membership has its own state.

**Signing in is not joining.** Single sign-on confirms who someone is. Whether they are a member is looked up afterwards (ID-03). An outside identity is bound to an account by issuer and subject; an email address can change and never merges accounts silently (ID-04).

**Two kinds of role.** Organization roles (owner, admin, member, guest) are about administration. Resource roles (viewer, commenter, editor, manager) are about files. An organization's administrator does not read private files by default; taking over is an explicit, audited act (AUTH-01).

**Authorization service.** One service answers for every module:

| Question | Used by |
| --- | --- |
| May this context do this action on this resource | Every stage 5 of the pipeline |
| The same for many resources at once | Lists, search, RAG (AUTH-09) |
| What can this context do with this resource (`canRead`, `canEdit`, `canShare` and others) | Clients and integrations (AUTH-11) |
| Why: which grants, groups, folders and links produce the answer | Sharing dialogs, administrators (AUTH-04) |

The effective answer is an intersection (AUTH-06): the subject's resource permission, the organization's policy, the application's delegation, the task's scope, the session's limits, and for an outside source that source's own current permission. Local policy only narrows what the source grants. Unknown and unsupported never mean allowed.

Folders have one parent. Grants are inherited downwards and add up; P0 has no way to reduce an inherited grant on a child (AUTH-03). Each module registers its resource types, its actions and how to resolve a reference. Mail, chat, contacts and calendar keep their own meaning of access and are not forced into folder inheritance (AUTH-13).

Organization roles are stored as role assignments, file access as grants with parent and group relations, policy as conditions, all in the workspace database. Replacing the engine later must not change the public meaning.

**People in every app** ([decision 0030](decisions/0030-people-and-mentions.md)). Finding, showing and mentioning people is shared like authorization: the organization module keeps the directory, with who may find whom and each member's agent; the client core keeps the @ picker and the person card that every app uses; a mention is a `MentionRef` in the core, which grants nothing, and the notifications module tells each person once. Packages PE1.

**Grant, setting, policy.** For Drive and the editors the answer has three layers, detailed in [design/permissions.md](design/permissions.md). A grant gives a role. A setting on a file or folder says how much a role may do there: who may comment, copy content, take a whole copy (duplicate, print, download, export), see who has access and add people. A policy of the organization says how far a setting may go. Each layer only narrows the one before it, settings on a folder are ceilings for what is inside, and the editors follow the result through the SDK's own permission points while the server refuses what it can refuse.

**Managing is a ladder.** Whoever creates a document manages it; above them are the managers of the folder and of the Drive, then the organization's administrators, then the deployment. An organization's administrator manages any document's settings and access from Admin, may loosen, tighten and lock them, and does not see the content: that takes an explicit takeover, which the owner is told about. There is no level for departments, because no identity standard carries one; groups from the directory take that place.

**Today.** Two ways of identifying a caller exist behind one seam, `identify(request)`: a workspace of one's own, where everyone is the same local person and the owner of the deployment's first organization, and accounts with OpenID Connect sign-in, sessions in a cookie and the issuer-and-subject binding. Organizations are built (W4, [decision 0020](decisions/0020-organizations.md)): a deployment holds several, made by its administrators; a membership has a role (owner, admin, member, guest) and a state of its own; people join by an invitation to their verified address, a verified domain or an organization open to everyone the deployment admits; groups hold people and groups. Admin has their pages for an organization's owners and administrators, and the deployment's organizations for its administrators; the account menu switches organizations and answers invitations. A `Principal` is a user, a kind, the scopes read, write and admin, and the organization its session works in with its role there, which every request's `ExecutionContext` carries. Every file and its content belong to an organization by constraint. Authorization is built for files (W5, [design/permissions.md](design/permissions.md)): the authorization module answers the four questions above from grants on users, groups and all members, inherited along the folders, the P0 settings of each file and folder with folders as ceilings, and the organization's floors in its configuration. Drive asks it on every route, every capability and every call of the documents port the document tools use, so a list shows only what the person may read, a file shared on its own appears at the top of "Shared with me" without the folder around it, and a refusal for want of any role answers as if the file did not exist. Each file in a list carries the person's role and capabilities, which the page follows: the Share dialog after Google's, menus disabled with the reason, and the editor shell read-only for someone who may not edit. Stars and openings are each person's marks. A capability may name the resources it works on and the action, and the pipeline asks the service before it runs. Membership is read on every call, so a person removed or a grant taken away is refused at once. The editors follow the same answers through the Univer SDK's permission points, and the collaboration service checks every way into it, people in an open document again every two seconds (W8, section 10). An organization's owners and administrators manage any of its files from Admin › Apps › Files without a role on it (W13): they find it, see who has access and each setting with where it comes from, put their own value on a setting and lock it with a reason the file's managers read and cannot get around, add or remove access and hand the file to another owner; none of it opens the file, and every look is in the audit log (`audited`). [guides/accounts.md](guides/accounts.md) describes what exists. A group administrator receives an explicit assignment for that group. Directory and settings operations check the current assignment, and grants and revocations publish events in the transaction of the change (W16).

W15 adds Team Drive membership and ceilings to the file resolver and the authorization service. Removing a member cuts off access to the Drive and its files even when an older grant would allow it. The editor permission points apply the same copy, print, and export decisions. An organization administrator can recover a Drive without obtaining a role on its files. A move checks the caller's current access to the source and destination in the same transaction as the placement and ownership updates ([decision 0051](decisions/0047-authorization-reads-in-file-transactions.md)).

## 9. Drive and files

*Answers DRV-01 to DRV-09.*

- A resource has a stable `resourceId` that renaming and moving inside a Drive do not change. A `documentId` names an editable instance and a `revisionId` a committed version. A plain attachment has no document.
- A personal Drive belongs to a member inside a workspace. A team Drive belongs to the workspace; its creator is an audit fact, not an owner.
- The database holds names, the tree, ownership, type, current version and deletion state. Bytes go through `BlobStorage` under keys made from stable ids, never from user-visible paths.
- Resource types register an opener, a previewer, an importer and an exporter. A Base's records and views stay in its own model; Drive is only the common entry.
- Univer's native content is what is edited. An Office file is an import or an export of a stated version. The binary and the native snapshot are never two independently writable sources.
- Mounting keeps the source's instance, file id, version and permissions. Importing makes a new resource that lives on its own. The interface shows which one is happening.
- Replacing content uses a base revision or an ETag. A conflict is never overwritten silently; the person can reload or save a copy.
- Upload, database reference, version commit and cleanup have explicit states. An object becomes visible after it is verified and committed. Deletion marks first and cleans later, and never removes a version that is still referenced.

**Today.** The catalog is the `files` module: entries in SQLite or PostgreSQL, bytes under stable keys in the configured directory or object store, rules in `platform/core/src/files.ts`. Ids are stable across rename and move. Folders and shared drives, upload, rename, move, star, trash, restore, permanent delete and copy work. The page's manifest gives each kind of file its editor or viewer, its cover and which uploads it converts. An uploaded Office file stays as it is and an editor file made from it holds the bytes until its editor converts them. A save names the revision it was made from and is refused when the file has moved on. Drive commits the verified bytes under a new key before its transaction points the catalog at that key. Readers can request a byte range. Existing files retain their keys. The Shared drives page lists organization-owned Team Drives (W15). Membership and policy are kept against the existing project root, and moving a folder re-evaluates its whole subtree without changing any IDs ([decision 0040](decisions/0040-team-drive-ownership.md)). A restore that changes placement uses the same transaction checks as a move. Mounts and the server-side registry of resource types remain planned.

## 10. Documents and collaboration

*Answers DOC-01 to DOC-06.*

The Office module contains Univer in three forms: the editors in the browser, a headless runtime on the server, and the collaboration service built from the Univer Server SDK. Import and export run in the worker.

**One write path** (DOC-02). A change to a document, whoever makes it, is a Univer operation submitted to the collaboration service. The service orders operations per document, removes duplicates by operation id, and persists them before confirming. A snapshot records the log position it corresponds to, so a restart or a reconnect restores and replays (DOC-04). The collaboration sequence number and the revision a person sees are different numbers. An agent or a script writes by joining the document through the headless runtime, as one more participant. Nothing overwrites a stored snapshot behind the collaboration state.

Each participant is authorized as themselves: one editor's permission is never another participant's (DOC-05). Presence and cursors are transient.

**Today.** Built (W8). On a workspace server every editor works on the file's unit in the Univer Server SDK's collaboration service, which runs in the API process with its tables in the workspace's database. A file's unit is made from Drive's content the first time it is opened, or from its template or an upload's conversion; the page loads the unit from the service and sends its changes there, and the service orders, confirms and keeps them. Drive's content and preview follow each committed change, written by the module itself, so lists, covers, search and downloads keep reading Drive. Two people, two tabs, or a person and a program edit one file at once and see each other's changes and cursors. The document tools change a document through the same service, as a participant under the caller's name (DOC-02). A restart loses nothing: the next change follows the last one kept (AT-09). Every way into the service asks the workspace (DOC-05): reading needs `read`, a changeset `edit`, or `comment` when it carries only comments; the SDK's permission points in the page ask through the service's authorization routes, so the canvas and Univer's own menus follow the person's role; people in an open document are checked again every two seconds, and anyone whose rights changed is told to ask again, while someone who may no longer read is put out of the session and the page closes the document within five seconds (AUTH-08). Version history and comments are the SDK's services, kept in the same database and checked by the workspace: versions need `read_history`, restoring `restore_version`, comments `comment`, and deleting someone else's comment `manage_access`. Import and export are tasks of the `exchange` queue, converted by the SDK's Exchange Service as the person who asked, when their turn comes ([decision 0021](decisions/0021-tasks-events-and-audit.md)). The headless runtime is the SDK's standard composition, `@univer-cli/headless-univer`, in the process running the Office task, including a standalone worker. A page with no workspace server behind it keeps saving whole snapshots in the browser. The service has no pub/sub between machines yet, which ties it to one process ([design/cluster.md](design/cluster.md#15-what-ties-todays-code-to-one-machine)).


**Programs change documents through named inputs.** Presentation tools work on slides and elements, smart table tools on fields and records, and whiteboard tools on items and connectors. They use the collaboration session of the calling person. Document export converts the current content and publishes the result through Drive, which checks the source export and destination creation permissions when adding the file. A tool takes rows for a sheet or Markdown for a document. The server does not run code a client sends ([decision 0002](decisions/0002-document-tools.md)). Running client code (the requirements' UaC) needs an isolated runtime first.

## 11. Worktree

*Answers WT-01 to WT-04.*

Worktrees are off by default, `features.worktree.enabled = false`, and are not built. Off means the same everywhere: no entry in the interface, no tool in the CLI or in MCP, and the server refuses related writes. Ordinary version history, comments and saving do not depend on it. If it is built (P1), creating, reading, changing, comparing, approving and merging are authorized separately, and a merge still checks the target's current version and the caller's permission to edit it.

**Today (W12).** The Office server registers `features.worktree.enabled` and its deployment variable `WORKSPACE_FEATURES_WORKTREE_ENABLED`. Admin records the organization’s disabled setting and version. Both running and restarted instances read this setting from the shared configuration repository. The API refuses authenticated requests under `/workspace-api/worktrees` and a file’s `/worktrees` with `503 not_enabled`. The capability catalog publishes no branch operations, so queued branch requests fail when the worker checks the current catalog.

## 12. Configuration, environment and admin

*Answers CFG-01 to CFG-08, ENV-01 to ENV-06, ADM-01 to ADM-06.*

**Definitions.** A module registers its configuration keys under its own namespace: type and schema version, default, the scopes that may set it, visibility, who may read and write it, how values from several sources combine, and when a change takes effect (`live`, `jobBoundary`, `restart`). The service returns, for a key and a context, the effective value with its source, whether it is locked and why, the expected version and the version each process has applied.

**Resolution.** A value is looked up in this order, and a later layer overrides an earlier one only for keys that allow it:

| Layer | Note |
| --- | --- |
| Module default | Published with the module |
| Deployment file | Defaults for the deployment |
| Deployment environment | Overrides the file for the same key |
| Organization | Only keys the deployment lets organizations set |
| Installation | One module or connection in one organization |
| User preference | Only keys marked personal |

Objects and arrays are replaced whole. Constraints are not ordinary settings: forbidding outside sharing, the allowed models, data residency combine by intersection or upper limit, and a lower layer can never widen them. A write that goes beyond what is allowed is refused with the reason (CFG-04).

**Secrets** are held by a secret store and referred to by `SecretRef`. Once written, a secret never comes back through configuration reads, exports, validation errors, logs, audit or events (CFG-05).

**Environment.** One loader reads environment variables at start, by the definitions the modules registered, merges the deployment file, validates, and hands the result to the configuration service. Modules, routes and pages do not read `process.env`. Platform variables start with `WORKSPACE_` followed by the module's namespace; an unknown `WORKSPACE_` variable is reported. Booleans, numbers, enumerations, URLs and lists have stated conversions, and the string `false` is false. What decides how the process starts (database, listening address, public address, secret store, which code is loaded) is the deployment's and usually needs a restart. Organization and personal settings are stored in the database through Admin, which never writes host files or pretends to change the environment.

**Admin** is a module of its own with an API, and the interface on top of it is replaceable. Modules contribute their configuration groups, form hints, administrative actions and optional pages; a new module needs no edit to a central admin router (ADM-02). Deployment administrators, organization administrators, module administrators and read-only auditors have different reach, and managing a module does not mean reading its mail or files (ADM-03). Saving uses an expected version. A connection test is its own authorized action. MCP does not offer configuration writes, module switches or secret operations unless an administrator opens them (ADM-06).

**First start.** The first administrator is created by a deployment-side command or a one-time credential, and the entry closes afterwards (ENV-05).

**Today** (W6, [decision 0012](decisions/0012-settings-and-secrets.md)). A module declares its settings in its manifest (`configuration`), each with its type, default, the scopes that may set it, whether it is a limit and when a change takes effect; the platform's own are in `platform/server-core/src/config/platform.ts`. At start the loader reads the deployment file (`WORKSPACE_CONFIG_FILE`) and then the environment by those definitions, with one stated conversion per type, stops the server with every value that does not fit, and reports each `WORKSPACE_` variable nothing reads. The configuration service (`config/service.ts`, token `CONFIGURATION`) resolves a setting through the default, the file, the environment, the organization, the installation and the person, with its source, a lock and its reason, and a pending state for a setting that takes effect on restart; a limit only narrows; a change names the version it was read at; secrets are sealed in the database and never read back through it. Values, their history and secrets are kept in both databases. Admin (`modules/admin`) is laid out in Google's sections, with the pages modules register and greyed places for what is not built; it lists every module's settings for the deployment's administrators, changes the organization's and shows the deployment's as their variables set them; its capabilities go over HTTP only. The first administrator is named with `pnpm admin:first`. `platform/server-core/src/config.ts` still reads the process-level settings itself, and a test keeps each of its variables declared. Drive's largest upload is the first module setting (`files.maxUploadMegabytes`). An organization's owners and administrators change its settings too (W4). Installation settings follow with W10.

G2 adds module validation for settings such as locale tags and IANA time zones. Its personal changes commit as a group with expected versions, a history entry per field and an outbox event. Admin uses the same service for organization changes and displays the deployment's locale variables in a read-only view.

## 13. Extensibility

*Answers EXT-01 to EXT-11, MOD-03.*

| Kind | Who installs it | Runs | Reach |
| --- | --- | --- | --- |
| Configuration | An administrator | Nowhere: it is data | Brand, theme, navigation, switches, templates, defaults. Hiding a menu changes no permission |
| Trusted module | Whoever runs the deployment | In the server process and in the client bundle | The public interfaces of other modules. Its own tables and migrations |
| Remote application | An organization, within what the deployment allows | Outside, on its own origin | The public API under its own, limited authorization |

A plugin's manifest states the most it may ask for. What an organization grants an installation can be less, and it is never access to all files (EXT-05). A tenant cannot upload code into the server. `node:vm`, worker threads and manifests are not isolation for untrusted code (EXT-06).

The [Northstar extension](../apps/sdk/README.md) demonstrates a company-branded Drive, a navigation link and a review-copy action for the file kinds its policy allows. An external package builds a versioned data manifest with the public SDK. The deployment operator installs that manifest, and the workspace registers its command in the normal catalog. The operation uses the person's existing Drive permissions. An organization's administrators can disable it; uninstall leaves files and audit records in their original workspace.

First extension points: navigation, file menu, resource type, opener, business command, event subscription (EXT-04). The supplement adds one: a context provider, through which an application tells Copilot what the person is looking at (COP-03). It is built (C1) as the client core's surface: the frame describes every page and an editor's session what is selected, in the core's context protocol; beside it, an app's manifest may contribute a side panel, drawn beside every page. Uninstalling never silently deletes business resources; a resource whose opener is gone is still recognized and can be exported (EXT-09).

**Today.** The page has `AppManifest` and `FileKind`: an app adds itself to the launcher, the New menu, the type filters and the open-with list by its package's `openWorkspace` field, from which `pnpm modules` writes `apps/web/src/apps/modules.ts`, and loads its editor only when a file opens. An app that is planned is greyed in the launcher and its page says what is coming: Mail, Calendar, Contacts and Sites are such places today. Chat opens conversations, threads and Drive cards. Meet opens its desktop or phone page for meeting links, ringing and in-call controls. A module is a feature (`module.json`), chosen after `pnpm install`: the core ones always, the others unless a copy leaves them out, and what is left out is in neither list nor the build. Modules register Admin pages the same way, into the console's sections. The server has `ServerModule` with a manifest that the host checks at start, and `WORKSPACE_MODULES` chooses which installed modules a deployment loads. Both are composed at build time. [guides/extending.md](guides/extending.md) shows how. There is no SDK for outside repositories, no per-organization installation and no remote applications.

## 14. Providers and connectors

*Answers CON-01 to CON-04, NAS-01 to NAS-04, NC-01 to NC-07, COM-08.*

| Interface | Does | Must not be mistaken for |
| --- | --- | --- |
| `IdentityProvider` | Confirms who someone is | Deciding file access |
| `BlobStorage` | Stores and returns bytes | Organizations, folders or per-user access |
| `DriveProvider` | An outside tree, its files, versions and effective capabilities | A local copy that can be granted freely |
| `EditorHost` | Opens and saves from inside another system | A place that trusts user or permission parameters |
| `PolicyExtension` | A company's extra limits | A way to widen what the source grants |
| `ModelService` | Calls a model for a use, chosen and limited by the organization's policy; inside the `models` module, one `ModelProvider` per kind of connection ([section 27](#27-models)) | Giving an agent access to files, or a module a key |
| `WorkflowBackend` | Durable steps, approvals, recovery | One fixed execution guarantee |
| `AgentProvider` | Runs an agent and says what it supports: streaming, tool calls, state, cancelling, resuming (COP-08) | A model, or permission to use a tool |
| `BindingProvider` | Connects elements of a page to data in a document, Univer's sheets first (SITE-04) | A way to read as the page's author |
| `RtcProvider` | Rooms and media for calls, mediasoup first (RTC-005) | Deciding who may join or publish |
| `TranscriptionProvider` | Timed segments from authorized audio, through an OpenAI-compatible speech service, outside first (RTC-043) | Knowing who a speaker is |
| `SummaryProvider` | Structured minutes with evidence, through the `ModelService` (RTC-046) | Confirming owners, dates or decisions |

A connector states what it supports: reading, writing back, conditional write, locks, versions, share management, event subscription, atomic move. What it lacks is switched off or offered plainly as copy or import. A service account that can read a share does not mean every user can (NAS-03). A module's contract and a provider's actual abilities are versioned separately, and replacing a provider runs the contract tests (COM-08).

A NAS is storage: an application-owned directory or an object store, with the tree, accounts and permissions kept by the workspace (NAS-01). Nextcloud is a `DriveProvider` and an `EditorHost`: WebDAV for files, the OCS share API for shares, its permission bits translated only inside the adapter. Read is not export, share is not managing access, and an unknown capability is not granted (NC-04). P0 delivers the contract and an open-read-only prototype.

**Today.** OpenID Connect implements `SignInProvider`. The directory and S3 implementations of [`BlobStorage`](../connectors/storage/DESIGN.md) serve Drive. Office uses the SDK’s file and document adapters with the same S3 connection. The Nextcloud provider remains part of W11.

## 15. Agents, MCP and automation

*Answers AG-01 to AG-08, MCP-01 to MCP-07.*

**One endpoint.** The platform has one MCP entry that collects the capabilities the deployment and the organization allow. A client connects once and discovers tools; it does not configure a server per module. A tool appears when its module is loaded, enabled, configured and ready, and the caller is authorized. A scope on a tool is not permission on the mail, event or file a call names; that is checked per call (MCP-02, MCP-03).

**Authorization.** The HTTP endpoint uses the authorization the MCP specification defines for the protocol version in use, and checks the token's audience, workspace and subject. The token a client presents to the platform is never passed on to a mail server or to Nextcloud; the backend uses its own stored source credentials.

**Delegation.** What an agent may do is the intersection of the user's current permission, the application's scope, the task's resources and actions, and the organization's policy (AG-02). No ordinary agent uses an account that can act as anyone. Every act records the actor, the person acted for, the client, the delegation, the task, the resource and the target version (AG-03). A task checks authorization, target version and feature switches again before it retries, resumes, reads something new or writes back (AG-04).

**Every app, every way in** ([decision 0028](decisions/0028-every-app-for-programs-and-agents.md), AGF-001 to AGF-015). Every action a person can take in an app is a capability on HTTP, MCP, the command line and flows; a channel left out names its reason, and `pnpm check` holds it. MCP is the way in for every agent and the command line for agents with a shell; MCP offers its tools by toolset, both carry the server's instructions and skills, and every error has a hint an agent can act on ([decision 0035](decisions/0035-ways-in-for-agents.md), AGF-016 to AGF-020). The command line's commands are generated from the catalog; the OpenAPI description and a TypeScript client generated from it are published; MCP tools carry annotations from each capability's effect and idempotency.

**Change.** The tool list follows module switches, configuration and authorization. A client with an old list is still refused by the server (MCP-04). The full list is paged in a stable order (MCP-06).

**Automation** takes its triggers, conditions and actions from the capability registry. A flow started by a user runs with that user's current permission; an organization's flow runs as a separately authorized service principal. Passing a resource reference from one step to the next passes no permission (AG-08). What a person works with is a flow: a starter and steps, described in words or put together from the registry's capabilities, kept as a file in Drive and run as the person who turned it on. People make, see and follow flows in the Flows app, after Google Workspace Studio, as a flowchart drawn from a definition verified before it is turned on; F3 makes runs durable with Temporal's semantics on the workspace's queues ([decision 0034](decisions/0034-flows.md), [requirements-flows.md](requirements-flows.md)). A flow's starter can also be the owner's Workspace Agent deciding when, and a step can be handed to it; flows stay data, the agent brings judgment only there ([decision 0033](decisions/0033-flows-and-the-agent.md)). [design/automation.md](design/automation.md) has the detail, the two kinds of automation (flows, which are data, and Workspace Script, plain JavaScript or TypeScript run in an isolated runtime once one exists) and the standards for agents the workspace follows: MCP for tools, OAuth for callers, A2A as a later step.

**Today.** One MCP endpoint exists, `POST /workspace-api/mcp`: Streamable HTTP, stateless, one JSON answer per request. Its tools are the capabilities served over MCP, filtered by the caller's scopes and by whether they can run now, and a refusal comes back as the tool's result. In a workspace of one's own it accepts only requests addressed to this machine. With accounts a program presents a token the workspace gave it for a person, as an OAuth 2.1 authorization server (K1, [decision 0023](decisions/0023-apps-sign-in-with-oauth.md)): an app registers itself, the person allows it on the consent page or confirms a device code, and every call is the person through the app, narrowed by the grant and checked again; an unauthenticated request is told where the authorization server is (RFC 9728). A program follows the tasks it asked for (`workspace.task.*`); a task an app asked for keeps its grant and runs only while the grant, the membership and the organization's word still hold, with what the grant allows now (AG-04, AT-13). The list is made for each request from the organization's services and the token, in pages of 50 by name with a cursor that survives changes (MCP-06, AT-38); a call of a tool that went is refused with the reason (MCP-04, AT-29). Administration is offered to apps over MCP only where the organization opened it, and then checked call by call (AT-50). Programs make flows: a starter, an event some module declares, and a step, a capability of another, both from the registry, run as the flow's owner in the worker, once per chain of work (W7, AT-33, AT-34). The command line, `pnpm cli`, signs in with a device code, or works as the local person of a workspace of one's own, and makes a command of every capability served over HTTP from the catalog, with its flags read by the input schema, `--help`, `--table`, `--wait`, exit codes by the kind of refusal, files up and down and the organization's events as they happen (W9, X2). There is no list-change notification, since the endpoint keeps no sessions ([decision 0024](decisions/0024-services-per-organization.md)); flows as files with several steps and a builder are F1. Every tool carries `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` from its capability, and every capability in the catalog is served on HTTP, MCP, the command line and flows or gives its reason for each it leaves out, which `pnpm check` holds with `scripts/capabilities.mjs` on the registry of a server put together with every module (X4, AGT-01). [guides/mcp.md](guides/mcp.md) lists the capabilities. [Developer tools](ui/admin.md#developer-tools-x5) in Admin reads the live capability and event catalogs. It lists the organization’s app grants and lets administrators revoke one through K1. It uses X1 to show delivery attempts and to pause, resume or test a subscription (X5, AGF-010).

**Agent access today (X7).** Account › Connect an AI assistant provides the MCP address, client setup and app grant controls. MCP lists the core toolset by default and supplies the same versioned skills as the CLI. Both adapters present recovery guidance. With a cursor an authorized caller can continue a long result, and a short-lived checked address serves binary content. [Connection guide](guides/mcp.md#connect-a-client) and [interface measurements](ui/README.md#connect-an-ai-assistant).

## 16. Events

*Answers EVT-01 to EVT-06.*

A change to local state and its outbox record commit in one database transaction; a worker delivers afterwards. An event carries its id, workspace, module, resource, version, execution identity and the request it came from, and by default refers to data instead of containing it. The envelope follows CloudEvents; reliability is the outbox's job, not the format's. Delivery is at least once, with deduplication, backoff, a failure state and replay; no side effect outside is assumed to happen exactly once. Events carry correlation and causation ids, and triggers have source filters, duplicate suppression and a run limit so a flow cannot trigger itself forever (EVT-06). Editing operations and cursors stay in the collaboration pipeline; what is published is a committed version or a summary.

**Outside subscribers** (AGF-004, AGF-005). An app with a grant, or an administrator, subscribes an address to event types narrowed by a resource. The worker delivers each event as a CloudEvents request signed by the Standard Webhooks scheme, at least once with a stable id, checking the subscriber's access before each attempt; a subscriber reads what it missed from a cursor. A task's events are the callbacks of long work. Built by X1 ([decision 0038](decisions/0038-outside-subscriptions.md)); the published client is X3.

**Today** (W7, [decision 0021](decisions/0021-tasks-events-and-audit.md)). The contracts are in [platform/core/src/event.ts](../platform/core/src/event.ts): `EventDefinition`, which a module declares in its manifest and the server checks at start and lists with the module, and `EventEnvelope`, CloudEvents 1.0 with the workspace, the module, the actor, the request, the correlation and the causation as extensions. A module publishes through `EVENTS` inside its change's transaction, which the outbox joins; the worker hands each event to every subscriber that wants it as a task of the `events` queue, so a delivery that fails is tried again with backoff, fails in the open and is tried again from Admin, and the change stays committed (AT-21). The files publish `files.file.created`, `changed`, `saved` and `deleted`, the organization `organization.member.joined` and `changed`, and a task someone asked for `workspace.task.completed`, `failed` or `cancelled` in the transaction that ends it. Admin lists an organization's events. Outside subscribers (X1, [decision 0038](decisions/0038-outside-subscriptions.md)): an app's grant or an administrator subscribes an https address with `workspace.subscription.create`, narrowed by kinds of event and a resource; each event goes as a task of the queue `events.outside`, a CloudEvent signed by Standard Webhooks with a secret shown once, after the owner's grant or role and their read access are asked again; retries follow a schedule of about a day and a half or `Retry-After`, then pause the subscription and tell its owner; each attempt is logged (`workspace.delivery.list`), and `workspace.event.list` reads from a cursor what was missed, for the days the organization keeps (7 by default, at most 15). A capability that runs as a task takes a `callback` address, a subscription of its own made before the task, told once when it ends. Deliveries reach only public addresses unless the deployment allows its private networks, and are checked again as they connect, against server-side request forgery. The live channel (K2, [decision 0037](decisions/0037-live-channel.md)) carries them to clients over one WebSocket per client, `/workspace-api/live`, with the messages of [platform/core/src/live.ts](../platform/core/src/live.ts): the bus tells it of each event once its transaction has committed, in the same process and without the `events` queue; each connection is sent the events of the types it subscribed to whose subject its principal may read, asked of the authorization service for every event, and an event about no resource goes only to the organization's owners and administrators; a client that reconnects with the last event it received is sent what it missed from the outbox, once and oldest first, or told to reload. The page's frame reads the catalog again on `files.file.*`, so Drive's lists and the editor shell follow what others change; without a server, the tabs of one browser tell each other through a `BroadcastChannel`. Events committed in another process reach its connections only through the outbox until the bus of N3.

## 17. Data, tenancy and operations

*Answers NFR-01 to NFR-08.*

- **Tenancy.** Every request, resource, task, cache entry and index entry has a `workspaceId`. Global identity tables are separate from tenant data, and constraints across tables prevent references across workspaces. Row-level security may be a second line; it does not replace authorization.
- **Database.** Two supported databases, chosen at installation ([decision 0004](decisions/0004-postgresql.md)): SQLite by default, which needs nothing installed and serves one machine, and PostgreSQL for a company that runs several instances or its own database operations. Several machines need PostgreSQL with a standby, an S3-compatible store and the bus ([section 26](#26-several-machines)). The choice is the deployment's and moves everything, the Univer Server SDK's tables included. A module declares a repository interface; SQL lives only in the database layer, once per database, with numbered migrations per module and one set of contract tests run against both ([decision 0001](decisions/0001-stack.md)). The requirements recommend PostgreSQL for P0 and allow another choice that keeps their meaning.
- **Secrets and sessions.** Service credentials, model keys and source tokens never reach the browser or a published event. An embedded session is limited to a subject, resources, actions, an audience and a lifetime.
- **Isolation of load.** Import, export, model calls and heavy calculation do not hold the API's event loop; they run as tasks in queues, with per-service concurrency and rate limits that honor `Retry-After`, timeouts, retries, circuit breakers, fair shares and quotas per organization, a length limit that refuses new work clearly, cancellation, and a state a person can see while it waits ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md); package W14).
- **Backup.** A backup covers the database, the file objects, the snapshots and the collaboration log with consistent references, and restoring is rehearsed.
- **Measured targets.** Baselines for file lists, batch authorization, opening a document, collaboration delay, export, search and connector write-back are set from measurement, not assumed.
- **Audit.** Sign-in administration, membership changes, grants, outside sharing, content changes, exports and agent acts are recorded, with who acted, for whom and through which application. Reading the audit log is itself authorized.

**Today.** Both databases are built (D1). With SQLite, the default, data lives under `.data`: `workspace.sqlite` (catalog, content, accounts, sessions), `blobs/` (uploaded bytes), and the Univer Server SDK's own `collaboration.sqlite` and `files/`. With `WORKSPACE_DATABASE=postgres` the tables are in the database `WORKSPACE_DATABASE_URL` names, the SDK's in its schema `collaboration` there, and `WORKSPACE_STORAGE` selects the directory or S3 for bytes. An S3 deployment keeps Drive objects and SDK files in the bucket and uses the SDK’s S3 sheet-block adapter with a fresh PostgreSQL collaboration database. SQLite and existing PostgreSQL collaboration databases keep their sheet blocks in their existing format. The repositories of files and accounts pass one set of contract tests on both, and the same rules for transactions; CI runs the tests on PostgreSQL 15 as well on every change, and the end-to-end suite on it every night, and `pnpm db:move` moves an installation from SQLite ([guides/installation.md](guides/installation.md)). No table has a workspace column: a row belongs to a user. Sessions are random tokens stored as hashes, in an HttpOnly cookie that counts only for requests from the workspace's own page. The server answers whatever runs it without anyone signing in: `GET /workspace-api/health/live` while the process serves, and `/health/ready` while the database answers and it is not shutting down; a request keeps the `x-request-id` a proxy gave it, or gets one, and the id reaches the `ExecutionContext` of every capability it calls. With `WORKSPACE_WEB_ROOT` the server hands out the built page as well, so that one process is the whole workspace: the container image (`Dockerfile`, with `compose.yaml` beside PostgreSQL) is built that way, and CI builds and starts it. Tasks wait in queues with limits, shares and leases, and the audit log records every command and refusal of the pipeline, read in Admin › Reporting ([decision 0021](decisions/0021-tasks-events-and-audit.md)). There is no metrics endpoint and no backup tooling beyond the guide. One budget is enforced: the script every visit starts with stays under 100 KB gzip.

## 18. The default client

*Answers MOD-01, MOD-02, EXT-02, EXT-04.*

The default client is one composition of client packages: a shell (routing, launcher, account menu, dialogs), the Drive pages, and an editor shell that every editor mounts into (title bar, menus, toolbar, save state). Apps describe themselves in manifests, and the first script carries only the manifests; editors and the SDK load when a file opens. Texts are messages with ids, in catalogs per module and language. Its look and behavior are measured against Google's products and recorded in [ui/](ui/).

For embedding (MOD-02), a portal opens the picker or an individual editor without opening the home page. The portal obtains an expiring session for its exact origin and the signed-in person's explicit resources. The frame checks its parent and exchanges the credential directly with its own workspace origin. Its API rechecks the current organization, the portal policy, delegated access and Drive permissions. An edit carries a stable change ID across retries. The collaboration service deduplicates the underlying changeset, while a deployment without collaboration confirms the save in Drive's versioned transaction. The [portal guide](guides/embedding.md) gives the sequence and an example.

**The interface is a pack.** What a person sees is four layers that change apart from each other: tokens (color, type, shape, spacing), a skin over the components' stable class names, the arrangement of commands into menus, toolbars and navigation, and the frames that lay a screen out. A pack brings some or all of them, and Google's look is the default pack. Commands, the editor behind `EditorSession` and what the person may do are under all four and belong to no interface. A company goes as far as it needs: a brand set in Admin without code, a pack installed with the deployment, or a client of its own on the public API. An organization decides which packs its people are offered, and a person may change among them. Detail: [design/interface.md](design/interface.md).

**Today.** Drive and the Office home pages offer a phone file list, search, New, a navigation drawer and per-file actions. They use the same capabilities and file permissions on both form factors. On a phone the apps, kinds and editors that register a mobile part show it, and the others show their desktop form. Every Office editor registers Univer's mobile interface ([design/clients.md](design/clients.md), [decision 0013](decisions/0013-clients.md)). The shell, product home pages, and both Univer theme adapters use the light and dark token set in `interfaces/google/`. Drive and editor shell styles are still being migrated. The arrangement and frames are in the existing components.

## 19. Coverage

Where each group of requirements stands. "Partly" means some of its P0 items hold in the running code.

| Group | Standing | What exists | What is missing first |
| --- | --- | --- | --- |
| MOD product modes | Partly | Standalone use; the host starts without Office and Drive and a deployment chooses its modules; a portal opens a restricted picker or Office editor | Native app editor integration (K5); visual reference measurements for Google Picker and embedded Docs |
| ARC structure | Partly | Modules, shared implementation for routes and tools | Separate processes, correlation ids, one pipeline |
| MONO repository | Partly | Workspace packages with exports; dependency rules and cycles checked in CI | Contracts as packages; SDK for outside repositories |
| CORE contracts | Partly | Shared wire types and catalog rules; `ResourceRef`, `ExecutionContext`, the error set and capability definitions | Runtime schemas for the models, types that follow from schemas, contracts as packages |
| DI | Partly | Typed tokens, manifests, start-up checks, start in dependency order, services limited to what a manifest names; the execution context passed with every capability call; per-organization enablement | The execution context on the page's routes (W5) |
| CAP capabilities | Partly | Registry, one definition served over HTTP, MCP and automation, availability states including `not_enabled` per organization, standard errors, idempotency keys, the audit record with the app a call came through, long capabilities as tasks, the command line over HTTP, a command per capability | The page's routes on the pipeline (W5), the CLI as a channel of its own |
| ID identity | Partly | OpenID Connect sign-in, issuer-and-subject binding; organizations, memberships with roles and states, invitations, verified domains, groups, admission at sign-in; their Admin pages, and the account menu's organizations and invitations; the workspace as an OAuth 2.1 authorization server for apps and programs, with consent, device codes, revocation and organization control (K1) | SCIM and roles given to groups (P1) |
| AUTH authorization | Partly | The authorization service with roles, grants on users, groups and members, inheritance along folders, the P0 settings with folder ceilings and organization floors, batch checks for lists, capabilities per file and explanations; Drive's routes, capabilities and documents port checked per action; the Share dialog and Shared with me; Team Drive roles, restrictions and ceilings, current authorization in move transactions, and Admin's pages for managing access and recovering managerless Drives without opening content ([design/permissions.md](design/permissions.md)) | Links, guests' limits, access requests, taking over a file |
| DRV Drive | Partly | Catalog, lifecycle, conditional save, team Drives with stable IDs and subtree moves, membership and settings, verified byte storage on disk and S3 | Type registry on the server |
| DOC collaboration | Yes | Editors and tools for sheets, documents, slides, smart tables and whiteboards on the Server SDK's collaboration service, Office exports published in Drive under the caller's permissions (T1), one write path with the workspace's checks on every way in, version history, comments, read-only and comment-only through the SDK's permission points, revocation within seconds, recovery after a restart, conversions and headless document tools as queued tasks | Pub/sub between machines (N4) |
| WT worktree | Yes | WT-01 and WT-02 enforced by the configuration switch, entry guards and absence from discovery | Branch editing and recovery (WT-03, WT-04) |
| EXT extensibility | Partly | Build-time app manifests; server modules with manifests checked at start; each organization turns the loaded modules on and off, and a module turned off stops new calls, its routes, its tasks and its events (EXT-11); a deployment installs an external SDK manifest with brand, navigation, file action and a company rule. Upgrade validates compatibility and uninstall preserves created resources | Installed instances per organization with their own credentials (EXT-05) |
| ADM, CFG, ENV | Partly | Definitions in manifests, the loader with stated conversions and unknown variables reported, resolution with sources, locks, narrowing limits, expected versions and pending restarts, sealed secrets, Admin for the deployment's administrators and each organization's, the services an organization has, manager recovery and locks for Team Drives, administration over MCP only where an organization opens it (ADM-06), the first-start command; Admin › Apps › AI models, with connections tested as an action of their own and keys sealed (ADM-05, CFG-05, A1), including delegated group settings with strictest-across-groups composition (W16) | Installations, a person's settings page, change events, approvals for administration over MCP, migration of a module's old values (CFG-08) |
| CON, NAS, NC | Partly | Application-owned directory, S3 object store, and the BlobStorage interface | Nextcloud provider and read-only prototype |
| AG, MCP | Partly | Global endpoint, its tools by the organization's services and the token, in pages by name; old calls refused with the reason; administration only where opened; a program's tasks, which an app's grant must still allow when they run (AG-04); flows from the registry, run as their owner with loop control (AG-06, AG-08); the command line; models added and replaced in Admin, by use, through the models module (AG-05, A1) | List-change notifications (they need sessions); approval policies for administration over MCP; flows as files (F1) |
| COM modules | Partly | The file suite works with no mail, chat or meetings | Module contracts; Chat and Meet, which are built here |
| STD standards | Partly | OpenID Connect; OAuth 2.1 for apps with PKCE, device codes (RFC 8628), dynamic registration (RFC 7591), revocation (RFC 7009) and resource metadata (RFC 9728); OpenAPI; MCP with paging; events published in the CloudEvents 1.0 envelope | SCIM (P1) |
| EVT events | Partly | Definitions declared in manifests; the outbox in the change's transaction; delivery as tasks with retries, failure and trying again; correlation and causation; loops stopped; the live channel to clients after commit, filtered by what each may read and resumed from the outbox; outside subscribers, signed, from a cursor (EVT-01, EVT-02, EVT-05, EVT-06, K2, X1) | Durable runs (EVT-04, F3), live events across processes (N3) |
| NFR | Partly | Session and secret handling, page size budget; SQLite and PostgreSQL, held together by contract tests, and the move between them; organizations by constraint; the audit log; queues with limits, shares, leases and standalone worker recovery; an optional isolated Chromium cover service | Backup tooling, metrics |
| SUP, COP Copilot | Partly | The module (C1): the context protocol with a provider for sheets, checked as the person's (COP-02 to COP-05); agent.md for the organization and the person, with the policy above (COP-06, COP-07); the provider `pi` on pi-agent-core with every model call through the models module (COP-08); capabilities as tools, as the person (COP-09, COP-10); sessions, runs and their records (COP-12); the AG-UI adapter (COP-11); SAT-01 to SAT-05 | A person's own model, within what the organization allows (COP-07, A2); providers for more apps; runs on W14's queues across machines; the Workspace Agent (WA1 to WA5) |
| SITE Sites | Partly | The module (S1): static projects with drafts, isolated previews, versioned releases and release-pinned Drive media. The company home (S4): one Site an organization designates, in the workspace's own header, with its audience, publishers and landing | Binding to sheets, on the server and in the browser (S2, S3) |
| RTC calls, Meet, meeting records | In part | Call and artifact contracts, scoped permissions and install features (R1, [section 25](#25-calls-meetings-and-their-records)); calls without media (R2): direct and group calls, invitations and ringing, admission by the origin's rules, moderation, one publishing seat per person across devices, Meet's page on desktop and phone, and calls from Chat's conversations with a card that follows the call | Media and signaling, the network, recording, transcription, minutes and production quality in R3 to R10 |
| AGF programs and agents | Partly | One catalog served over HTTP, MCP and flows; events in CloudEvents from the outbox; tasks; apps' delegation; the command line with a command for every capability, made from the catalog (X2); outside subscriptions signed by Standard Webhooks, with access asked before each attempt, retries, a log, a test delivery and a cursor, and callbacks from task events (AGF-004, AGF-005; X1); `pnpm check` refusing a capability without schemas, a description, its effect, idempotency and reach or a reason for each channel it leaves out, and an event without a schema; MCP tools annotated from their capabilities (X4); the capability and event catalogs, organization app grant controls and subscription delivery tools in Admin (X5). X7 covers scoped toolsets, shared skills, client setup, error recovery and result continuations (AGF-016–020, AGT-12–16). Outside connections for flows (X6): services an administrator registers with their proof, operations, users, kinds of data and approvals, steps that call through one and wait for a signed callback valid once (AGF-013 to AGF-015, AGT-10, AGT-11) | Mutual TLS as a connection's proof |
| MAIL Mail | No | The requirements, the decision on providers and Stalwart, the plan ([modules/mail](../modules/mail/README.md)) | Everything, in packages E1 to E7, and bringing old mail in with E8 ([decision 0046](decisions/0046-old-mail-brought-in-with-vandelay.md)) |
| CHAT Chat | Partly | Direct and group conversations, spaces, threads with read positions of their own, notifications, guests and history grants, Drive cards and uploads with the way back to the thread, search under the workspace's control, retention and Admin › Apps › Chat, on a Matrix homeserver run apart; the page reads through the Chat service ([decision 0049](decisions/0049-chat-page-reads-through-the-service.md)) | The deployed load test (CAT-27), left to the second phase by [decision 0064](decisions/0064-load-figures-wait-for-the-second-phase.md); Tuwunel deployment and restore qualification, meeting cards' Join (Meet), the optional integration pilots, encryption |
| CAL calendar and to-dos | No | The requirements and decision 0029 ([modules/calendar](../modules/calendar/README.md)) | Everything, in packages L1 to L4 |
| PEO people and mentions | No | Organizations, members, groups and guests, which the directory builds on; Chat's rule that a mention is a reference | The directory as capabilities, `MentionRef`, the picker and the card (PE1) |
| KNO knowledge | Partly | The content index (KG1): passages from Drive, Office and Chat through a port in the core, words and vectors on both databases, every result checked against the caller's access at the query, removal with the source's events, the organization's switches by source and place in Admin › Apps › Knowledge, `knowledge.search` and `knowledge.passage.get` on every channel, embeddings kept to private connections where the organization says so. The graph (KG2): the core ontology, facts modules declare, entities and relations with their sources cut to the caller, `knowledge.entity.*`, `knowledge.ontology.describe` and `knowledge.answer` | The other sources as their modules come (Mail, calendar and to-dos, meetings, Sites); filters by people and time; a page of results in the client; the figure at ten million passages (KNO-050, [decision 0064](decisions/0064-load-figures-wait-for-the-second-phase.md)); knowledge drawn by a model (KG3) |
| WSA Workspace Agent | Partly | Group administrators and the group-scoped external-action rule (W16, WAT-25 and decision 0042); personal effective limits combine all group memberships | The agent identity, runtime and additional policies in WA1 to WA3, and the organization's own agent in WA5, after Copilot (C1) |
| ENT first enterprise release | Partly | What section 1 of the supplement lists: storage on the server, company sign-in, members, Team Drives, sharing, handing a file over, the audit, collaboration | Drafts on a conflict, hashes of originals, bounded sessions and back-channel logout, a leaver handed over in one step, protected files in approved browsers, the backup command, the journal and the held restore: EN1 to EN3 ([decisions 0044](decisions/0044-protected-files-in-approved-browsers.md) and [0045](decisions/0045-restore-keeps-revocations.md)) |
| FLW Flows | Partly | A starter from one module's event running a capability of another, as the owner, with loop control (W7) | The app, the editor, the checks and durable runs (F1 to F4) |
| AI-07 translation | Partly | New Office copies with formatting, formula cells and organization terms preserved. Private on-demand translation with the Chat module installed. Both provider protocols exercised on SQLite and PostgreSQL. | Signed-in Google Docs and Chat comparisons at desktop and phone sizes ([A3](../modules/translation/PLAN.md)). |
| VOI voice input | Partly | The voice service of the models module with both server recognition adapters, the shared voice input, usage and audit (V1); Copilot's composer, spoken prompts marked and speaking during a run (V2); recognition on the device and the maker's service behind the organization's switch (V4); Chat's composer and voice messages with transcripts (V3) ([section 27](#27-models)) | Tidied transcripts and answers read aloud (V5); voice in encrypted rooms, when Chat has them |
| GLB globalization | Yes | The contracts and Intl runtime (G1). Personal and administrative settings, field-by-field resolution, request and task context, and preference change events (G2). The page's English and Chinese message catalogs (G3.1). The five kinds of time with a clock that is passed, recurrence, iCalendar, business calendars with versions, and flows on a schedule in a named time zone (G4). Graphemes, collation, direction, search by language and the declaration of a deployment's fonts (G5). | Managed catalogs, events stored in their own time zone with the calendar, shipped fonts, broader locale coverage and regions (G3.2, G6 to G10, L1) |

## 20. Migration

The order below keeps the product working at every step. Each step is a work package in [roadmap.md](roadmap.md) with the acceptance scenarios it must pass.

1. **Packages.** Turn the folders into workspace packages without changing behavior: `core`, `server-core`, `client-core`, the Drive and Office domains, the two apps. The boundary rules move to package exports.
2. **Contracts and the pipeline.** `ResourceRef`, `ExecutionContext`, the error set, capability definitions with schemas, the registry and the pipeline. Convert the existing routes and tools to capabilities; rename tools to the namespace rule.
3. **Module manifests and DI.** Tokens, module scopes, start-up checks, lifecycle. The minimal host starts without Office and Drive.
4. **Workspaces and members.** A workspace id on every table, organizations, memberships, invitations, guests.
5. **Authorization and sharing.** The authorization service, grants, inheritance, sharing with members and guests, capabilities for the client, batch checks.
6. **Configuration, environment and Admin.** Definitions, the loader, the store, secrets, the Admin API and a generated interface.
7. **Events and one automation example.** Outbox, envelope, delivery, a trigger in one module that runs a capability of another.
8. **Collaboration.** The editors move to the collaboration service; document tools write as participants; version history.
9. **Programs.** Authorization for MCP clients, delegation, tasks, paging and list changes, the CLI.
10. **Embedding and the extension examples.** Embedded picker and editor; the three examples of EXT-10, one of them built with the public SDK.
11. **Storage and Nextcloud.** `BlobStorage` with a local and an S3 implementation; the Nextcloud contract and read-only prototype.

Beside these and before step 4: **PostgreSQL as the second database** (package D1). Repositories become asynchronous and get a second implementation, so that the tables of steps 4 to 7 are written for both databases from their first day.

Beside these, once the platform's steps 3 and 6 are in: **several machines** (packages N1 to N9, [section 26](#26-several-machines)). Shared storage comes first, then the cluster and joining, the bus, the roles as processes, and the database's locks.

Beside these from step 2 on: **globalization** (packages G1 to G10, [section 23](#23-globalization)). Its contracts need only step 2; its settings need steps 4 and 6, its notifications step 7.

## 21. Decisions and open parameters

Decided:

| Decision | Record |
| --- | --- |
| TypeScript everywhere on Node; Fastify; SQL by hand behind repository interfaces, no ORM; Rust only as an engine behind a TypeScript interface | [0001](decisions/0001-stack.md) |
| Programs change documents through tools with named inputs; the server runs no client code | [0002](decisions/0002-document-tools.md) |
| The requirements document governs; connectors before self-hosted communication modules; media editors as ordinary modules; the `WORKSPACE_` prefix stays; all documents in English | [0003](decisions/0003-requirements-baseline.md) |
| SQLite by default and PostgreSQL as a supported choice at installation; repositories asynchronous, written once per database, held together by contract tests | [0004](decisions/0004-postgresql.md) |
| PostgreSQL 15 or later; its transactions take turns under one lock, as SQLite's writers do; the tests start PostgreSQL from `embedded-postgres`; the moving command copies the workspace's tables | [0010](decisions/0010-postgresql-in-practice.md) |
| The file model is the platform's and stays in `platform/core`; Drive's own routes move to `modules/drive/contracts` | [0011](decisions/0011-file-model-is-the-platforms.md) |
| Secrets sealed in the database; Admin changes the organization's settings and shows the deployment's; the first administrator named by address | [0012](decisions/0012-settings-and-secrets.md) |
| Only publicly released packages from the public registry; what exists only unpublished is built here or waits | [0005](decisions/0005-public-releases-only.md) |
| Chat and Meet are built here; whatever is heavy is a Rust engine behind a TypeScript interface | [0006](decisions/0006-chat-and-meet-built-here.md) |
| The Univer development license comes with the repository; a deployment's own licenses stay out of it | [0007](decisions/0007-development-license.md) |
| Modules are put together by a small container of the host's own: typed tokens, manifests checked before start, no decorators | [0008](decisions/0008-own-module-container.md) |
| Globalization joins the requirements; the interface languages are Univer's 19; format conventions go to Univer as `region`; the time zone is one resolved setting and a meeting keeps its own; `WORKSPACE_` names; packages G1 to G10 | [0009](decisions/0009-globalization-baseline.md) |
| Native apps in their own repositories on published, versioned protocols; form factors for Drive, Office homes and Univer mobile editors | [0013](decisions/0013-clients.md) |
| The requirements are in English | [0014](decisions/0014-requirements-in-english.md) |
| Calls: mediasoup from npm in a media process of its own; sherpa-onnx for speech; calls in the native apps; the modules `rtc`, `recording`, `transcription`, `minutes`; packages R1 to R10 | [0015](decisions/0015-calls-meetings-and-minutes.md) |
| Heavy work is optional, outside first, and queued: models, media, recording and browsers as services reached by URL, the project's own under `services/`; durable queues with visible waiting | [0016](decisions/0016-heavy-work-optional-and-queued.md) |
| Several machines: one package with roles; PostgreSQL with a standby, an object store and Redis in every cluster; machines join by token over npm and systemd; one company's cluster first, cells later | [0017](decisions/0017-several-machines.md) |
| Models: one `models` module calls every model, by use; connections, models, uses and policies in Admin › Apps › AI models; the Vercel AI SDK inside; deployment, organization and person each narrowing; private model servers and an optional `services/llm`; translation by language models and machine translation services; a service of one feature configured with it; automatic translation in Chat | [0018](decisions/0018-models.md), [0053](decisions/0053-automatic-translation-and-dedicated-services.md), [0054](decisions/0054-ai-features-are-turned-on.md) |
| Licenses: nothing under terms that forbid commercial use or are only source-available, no copyleft in the workspace's code or images, Univer under its own terms; checked in `pnpm check`, notices written by the build; Valkey, SeaweedFS and an LGPL FFmpeg as the defaults | [0019](decisions/0019-licenses.md) |
| Organizations: several per deployment, made by its administrators; the first keeps what the deployment had and is open to everyone it admits; joining by a verified invitation, a verified domain or an open policy; owners, admins, members and guests; groups of people and groups | [0020](decisions/0020-organizations.md) |
| Tasks, the outbox, the audit log and idempotency keys in the workspace database; stores that join the caller's transaction; leases; the worker as a role of the server process; delivering an event as a task | [0021](decisions/0021-tasks-events-and-audit.md) |

Open, with the current proposal. These are the parameters the requirements leave to review (their section 21), narrowed to this codebase:

| Parameter | Proposal | Settled by |
| --- | --- | --- |
| DI container | Settled: a small container of the host's own in `server-core`, typed tokens and manifests, no decorators ([decision 0008](decisions/0008-own-module-container.md)) | Package W3 |
| How schemas are authored | JSON Schema as the wire format, written so that TypeScript types follow from it. Step 2 wrote them by hand next to the types and checks outputs against them in the tests; deriving the types is still to be tried ([platform/core/DESIGN.md](../platform/core/DESIGN.md#open)) | A trial before the models get runtime schemas |
| Monorepo tooling | Settled in step 1: pnpm workspaces; `scripts/boundaries.mjs` checks the dependency graph from each package's declared dependencies and exports; one TypeScript configuration for the page and one for the server, without project references. No build orchestrator until build times ask for one | Step 1 |
| First MCP clients and protocol version | The version the installed MCP SDK negotiates; clients to be named and tested | Step 9 |
| Secret store | Settled: sealed in the workspace's database with a key from `WORKSPACE_SECRET_KEY` or the data directory, behind `SecretStore` ([decision 0012](decisions/0012-settings-and-secrets.md)) | Step 6 |
| How long a revoked permission may still hold | Per source, published | Steps 5 and 11 |
| Sharing defaults | Settled: editors add people and do not manage access; links for anyone off. The other defaults are in [design/permissions.md](design/permissions.md) | Review of the design before step 5 |
| First agent runtime for Copilot, and whether AG-UI is used | Settled: pi-agent-core behind `AgentProvider` ([decision 0041](decisions/0041-agent-runtime-pi.md)); Copilot's own run events, with AG-UI as an optional adapter ([decision 0051](decisions/0051-ag-ui-as-an-optional-adapter.md)) | Package C1 |
| The provider of Chat | Matrix/Tuwunel with a private origin and Workspace-controlled search ([decision 0039](decisions/0039-controlled-chat-search.md)) | Deployment, revocation and backup qualification in M1.1 |
| The media engine for calls | Settled: mediasoup from npm, in the optional media service `services/media` behind `RtcProvider`; LiveKit or a Rust provider stay possible ([decision 0006](decisions/0006-chat-and-meet-built-here.md), [decision 0015](decisions/0015-calls-meetings-and-minutes.md)) | Confirmed against real calls in packages R3 and R9 |
| The models of the optional local speech service | Among those whose license allows commercial use; the FFmpeg build is settled as an LGPL one ([decision 0019](decisions/0019-licenses.md)) | Package R6 |
| The project's own license | None chosen; every dependency is permissive, so any choice stays open ([decision 0019](decisions/0019-licenses.md#open)) | The owner, before publishing |
| The second interface pack, and who chooses a pack | Settled: the second pack follows Microsoft 365, after the default suite is complete. An organization decides which installed packs its people are offered, and a person may change among them ([design/interface.md](design/interface.md)) | Built in package U3 |
| Where the file model lives | Settled: the platform's. `WorkspaceFile` and the catalog rules stay in `platform/core`, since every app that makes files uses them and both cores need them; Drive's own routes move to `modules/drive/contracts` ([decision 0011](decisions/0011-file-model-is-the-platforms.md)) | The owner, 2026-11-20 |
| Taking a file over | Off until an organization turns it on; a reason and an end date; the owner is told; a second administrator's approval as an option | The owner, before package W13 |
| First formats and Office abilities | What the installed Univer version supports, verified with real files and published as a matrix | With each release |
| A calculation time zone and right-to-left content in Univer | Settled: Univer adds a time zone and an injectable clock per workbook, and right-to-left in the rendering layer; the workspace is built for them and moves to the release that has them ([design/globalization.md](design/globalization.md#11-what-comes-from-univer)) | The owner, 2026-11-20 |
| The order of the languages | Settled: English and Simplified Chinese first and complete; the other 17 in place, falling back to English and not offered, then finalized and reviewed all at once (decision 0009) | The owner, 2026-11-20 |
| The Temporal implementation | Native where a runtime has it, otherwise a published polyfill behind one adapter | The support matrix in G4 |
| Retention of content and trash | Configurable, set per delivery tier | Step 6 |
| Performance and recovery targets | Set from measurement | Step 8 |

## 22. Copilot and Sites

*Answers SUP-01 to SUP-03, COP-01 to COP-12 and SITE-01 to SITE-14 of the supplement, and WSA-001 to WSA-066 of the Workspace Agent's.*

Two more modules of the ordinary kind. Each registers its capabilities, events, configuration and admin contributions, and core knows neither of them.

**Copilot** is the workspace's own assistant in the client. It is one more client of the capability registry, next to outside assistants on MCP and to flows, and not a gate that agents pass through. Applications tell it what the person is looking at through context providers, and what a page reports is checked on the server. It is each person's **Workspace Agent**, named and with a face: an account of the kind `agent` bound to the person, which never holds more than they do at that moment, acting by their delegation; and it also works on its own, proactive by default, doing what affects only its person and proposing the rest, within rules set at four levels, the deployment, the organization, a group with administrators of its own and the person, each above the next and the strictest winning, checked before every call it makes ([requirements-workspace-agent.md](requirements-workspace-agent.md), [decision 0032](decisions/0032-workspace-agent.md), [decision 0042](decisions/0042-agent-permissions.md); packages W16 and WA1 to WA3). Its face is a robot or a creature drawn from open CC0 styles, its name one of a list in its person's language ([decision 0043](decisions/0043-agent-faces-and-names.md)); an organization's own agent follows later (WA5). Its agent runtime is a provider; the first is pi-agent-core, whose every model call goes through the models module and whose only tools are capabilities ([decision 0041](decisions/0041-agent-runtime-pi.md)). AG-UI is an optional adapter for showing a run. Chat stays a tool for people and depends on none of this. Detail: [design/copilot.md](design/copilot.md).

**Sites** holds pages that an agent writes as HTML, with drafts, previews and releases. Generated code is untrusted: it runs on a separate origin without credentials and reaches data through a bridge. A page can be bound to a sheet in both directions, through a binding built here on Univer's public API, and data is always read as the visitor, never as the author. Editing a site and editing its data are different permissions. Employees make, publish and share Sites as they do documents; drafts come from the editor, Copilot, or an outside agent over MCP and the command line, which publish only where the organization allows it. An organization's administrators can make one Site its company home, owned by the organization, drawn inside the workspace's own header and navigation and opened after signing in. Detail: [design/sites.md](design/sites.md).

**Today.** Copilot is built (C1, [modules/copilot](../modules/copilot/README.md)): its button in every app's header opens its panel beside the page, and `#/copilot` is its own page; what the person has open comes in the context protocol of the core (`platform/core/src/surface.ts`), from the frame and, inside a sheet, from the sheets editor, and is checked on the server as the person's; a run acts as the person through the pipeline on the agents' way in, on pi-agent-core with every model call through the models module (`copilot.chat`), asks before what leaves the workspace or cannot be undone, keeps its target while the person moves on, and is followed as server-sent events, by programs through its capabilities and by AG-UI clients through `protocols/ag-ui` ([decision 0051](decisions/0051-ag-ui-as-an-optional-adapter.md)). agent.md and the organization's policy are settings. The Workspace Agent's own account, rules and proactive work are WA1 to WA3. Sites is built as static projects (S1) and as the company home an organization designates (S4, [modules/sites](../modules/sites/README.md)); binding to sheets waits for S2 and S3.

## 23. Globalization

*Answers GLB-001 to GLB-060 of the globalization requirements.*

Four settings are kept apart and none is guessed from another: the interface language, the format region (what Univer calls `region`), the time zone and the deployment region (GLB-001). The first three are configuration definitions of section 12, resolved field by field from the person, the installation, the organization and the deployment, with locks an administrator sets and a trace of where each value came from (GLB-013, GLB-016). They resolve into an immutable `LocalizationContext` that travels in the `ExecutionContext` of every request and task (GLB-008). Documents, events, meetings, sites and schedules keep their own settings, fixed when they are made; what a person sees never changes what is stored (GLB-006, GLB-015).

The interface languages are Univer's, 19 today, so that a page and the editor in it never disagree ([decision 0009](decisions/0009-globalization-baseline.md)). Messages have ids and ICU syntax, and each module ships catalogs that are loaded when needed, overridden by an organization and published with versions (GLB-019 to GLB-024). The time zone reaches every module and SDK that takes one: Univer gets the interface language as `locale`, the format region as `region` and the direction as `direction`; a meeting keeps its own zone and each participant sees it in theirs. A workbook's calculation time zone and right-to-left content come with a later Univer release, for which the workspace is built. Time is handled in five types with Temporal's semantics (GLB-027). The deployment region and residency are kept by a module of their own, checked before protected data is stored, processed or sent (GLB-055 to GLB-058).

Detail: [design/globalization.md](design/globalization.md). Packages G1 to G10 in the [roadmap](roadmap.md#globalization).

**Today.** The contracts and Intl runtime supply the tags, supported languages, formatting and context (G1). Settings and Admin resolve language, format region and time zone from their own layers. The signed-in page applies the saved preferences and uses the device zone for display only when the person enables it. The server passes the context to capabilities and snapshots it for queued tasks (G2). English and Simplified Chinese catalogs ship with the page (G3.1). Univer receives the interface language. The five kinds of time, a clock that is passed, recurrence and cron by local intent, iCalendar and working days are in `platform/intl`; the calendar module answers time for programs and keeps business calendars with their versions; a flow starts on a schedule in a named time zone (G4). Editor formats, stored events, managed language packs and deployment regions are covered by later packages.

## 24. Clients beyond the page

*Answers MOD-01, MOD-02 and the client side of ARC-04.*

The page has two form factors, and apps of their own run on iOS and Android, in repositories of their own. Both use only the published protocols: the capabilities over HTTP with OpenAPI, OAuth 2.1 for apps, a live channel carrying the event envelope, push through a notifications module, resumable uploads, file links the apps claim, and the page's mobile editors in a WebView for documents. The protocols change by rules: additive within a version, a new version served beside the old one for anything else. Detail: [design/clients.md](design/clients.md), [decision 0013](decisions/0013-clients.md); packages K1 to K5 and MW1, MW2 in the [roadmap](roadmap.md#clients-phones-and-apps-of-their-own).

**Today.** The form factors are built, with every Office editor on Univer's mobile interface, and `/d/<id>` links with the files Apple and Android read for the apps a deployment names. Sign-in for apps (K1) and the live channel (K2) are built: an app opens `/workspace-api/live` with its token and receives the events its person may read. Push, resumable uploads and the embedded editor are not built.

The notifications module renders inbox entries in each reader’s language and time zone. Its bounded queue delivers to registered devices through configured push providers ([decision 0052](decisions/0052-notifications-rendered-per-reader.md)).

## 25. Calls, meetings and their records

*Answers RTC-001 to RTC-060 of the requirements on calls, Meet and meeting records.*

Calls are shared: Chat and Meet both use the `rtc` module, and each works without the other (RTC-001). `rtc` owns the call (`CallSession`, invitations, participants, endpoints) and enforces the workspace's rules on signaling and on every media object; Chat owns starting a call from a conversation, and Meet owns what makes a call a meeting. Recording, transcription and minutes are modules of their own, each a feature chosen at install, each with its own actions and states (RTC-027, RTC-060).

The API holds the control plane: commands, authorization, the signaling gateway over WSS, and the state in the workspace database. What is heavy is a service reached by URL, and the main install carries none of it (RTC-059, RTC-061): the media service runs mediasoup from npm, its C++ workers forwarding the packets, and answers the API over an internal RPC that no client reaches (RTC-003, RTC-023); the recorder service receives tracks through a controlled RTP exit and writes them with FFmpeg (RTC-038); both are optional services of this project. Speech recognition and minutes go from the worker's queues to OpenAI-compatible services, outside ones first, or the optional local speech service on sherpa-onnx (RTC-043, RTC-046, RTC-062). Business ids and media ids are kept apart, a room binding with a lease and an epoch decides which node owns a call's media, and a lost media node means a new epoch and media negotiated again, shown as such (RTC-015, RTC-019, RTC-020).

A callee is reached before joining by the live channel and, on a closed phone, by push through the notifications module; only an endpoint that joins opens signaling (RTC-007, RTC-056). The signaling protocol is published and versioned with the other client protocols, so the native apps join calls on libmediasoupclient without this repository (RTC-055, [design/clients.md](design/clients.md)). The default interface follows Google Meet (RTC-057).

Detail: [requirements-rtc-meet.md](requirements-rtc-meet.md), [decision 0015](decisions/0015-calls-meetings-and-minutes.md), [decision 0016](decisions/0016-heavy-work-optional-and-queued.md); packages R1 to R10 in the [roadmap](roadmap.md#calls-meet-and-meeting-records).

**Today.** The four R1 features have installable packages. Meet requires RTC, and Chat can install on its own with its Matrix provider. Meet persists each business meeting separately from its calls. A recurring link leads to the active occurrence, with its own admission, participants and in-call messages. The page lets a member join without a microphone or camera. The RTC service checks a session's current membership, endpoint, grant and media ownership. The Recording service checks actions on each artifact through workspace authorization, including rights on its source for sharing. Worker permissions recheck the scheduler's stored delegation, region, membership and resource revision. Both databases retain service attribution in the audit. R2 supplies call state and membership: direct and group calls with ringing, and calls started from Chat's conversations, whose members join them and whose timeline shows each call as a card. R3 supplies media, and R5 to R7 supply recording and inference. The [Chat provider verification](../modules/chat/VERIFICATION.md) is recorded.

## 26. Several machines

*Answers ARC-01, DI-04, DOC-06, NFR-03, NFR-04, NFR-06, NFR-08.*

The same code and the same npm packages run on one machine or on many. On many, each machine runs one or more roles of one package: `api` (the page, the HTTP API, MCP, sign-in, call signaling, the live channel), `collab` (Univer collaboration), `worker` (the queues), and the optional services of section 25, `media`, `recorder`, `speech` and `chat`. A load balancer sits in front of `api` and `collab`; `worker` pulls; `media` is reached directly at the machine a call is placed on. The machines share PostgreSQL with a standby, an S3-compatible object store and a bus of the Redis protocol, Valkey by default ([decision 0019](decisions/0019-licenses.md)); SQLite and the data directory serve one machine only.

Consistency comes from the database, as the Univer Server SDK keeps collaboration correct on several nodes: changes are conditional on revisions and idempotent, events leave through the outbox, whatever has one owner holds a lease with an epoch, caches carry versions, leases use the database's clock, and what the bus carries between machines is a hint a client can recover without. A machine joins with a token made in Admin › Cluster: it checks the cluster by the fingerprint in the token, gets a certificate of its own, and receives the configuration its roles need and nothing more; machines then talk over mutual TLS. Each machine writes itself into a roster in the database and keeps a heartbeat there; the optional services, which get no database credentials, do so over a control connection, and are called at the address the roster gives. A `gateway` role routes requests to the machines the roster names, so a machine added or removed needs no configuration; a company's own load balancer gets its configuration printed from the roster. Upgrades go one machine at a time, with migrations in two releases. Beyond one company's cluster the workspace grows by cells, not by a distributed database. One machine installs and starts with one command, `npx @open-workspace/server`, and becomes a cluster's first with `cluster enable` (N0).

Detail: [design/cluster.md](design/cluster.md), [decision 0017](decisions/0017-several-machines.md); packages N1 to N9 in the [roadmap](roadmap.md#several-machines).

**Today.** One machine runs from a checkout, a locally built container image, or the [server npm package](../apps/server/README.md) built from the checkout. CI installs the package from a private registry on Node 24. It starts the API and built page, creates the data directory and secret key, and prints a one-use first-administrator link. It supports SQLite and PostgreSQL, systemd and launchd definitions, upgrades and a deployment license. Collaboration still runs without cluster pub/sub, and features are selected per machine. The server exposes readiness and request IDs. Optional service installation, cluster joining and public distribution are tracked in [#51](https://github.com/dream-num/open-workspace/issues/51).

## 27. Models

*Answers AG-05, COP-07, COP-08, CFG-04, CFG-05 and NFR-02, and GLB-054 to GLB-057 for models; RTC-043 and RTC-046 through it; VOI-001 to VOI-054 for voice input.*

One module, `models`, calls every model. Copilot, translation, transcription, minutes, writing help in the editors, search, flows and Sites declare their uses in their manifests (`copilot.chat`, `minutes.summary`, `knowledge.embedding`) and ask the module's `ModelService` by use; none holds a key, names a provider or imports an SDK. An administrator connects providers, relays such as OpenRouter and the company's own model servers in Admin › Apps › AI models, from presets, with keys sealed as secret settings; turns on the features the company wants, each with the model confirmed for it, a default by kind being only what Admin proposes ([decision 0054](decisions/0054-ai-features-are-turned-on.md); today a use is on and takes the default until A6); and assigns models, fallbacks and limits per use. The deployment, the organization and the person each narrow what the level above allows (CFG-04).

A call is resolved to a model, checked against the policy (the model allowed, where the data may go, the budget), queued on its connection (W14), made through the Vercel AI SDK inside the module, retried on a fallback that satisfies the same policy, and recorded as usage. Machine translation services have adapters of the module's own beside the SDK. They are dedicated services: configured with the translation feature in Admin › Apps › Translation, not among the connections, and called through the same checks, queue and usage records ([decision 0053](decisions/0053-automatic-translation-and-dedicated-services.md)); A5 moves them there. A company that keeps its data on its machines connects its own model servers, marked private, or runs the optional `services/llm` on node-llama-cpp behind the same OpenAI-compatible API ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)).

Detail: [design/models.md](design/models.md), [decision 0018](decisions/0018-models.md); packages A1 to A4 in the [roadmap](roadmap.md#models).

**Voice input** in Copilot and Chat is speech recognition through the same module (VOI-001 to VOI-054). One `VoiceInput` in client-core serves every composer; a session starts with an HTTP call that checks the use, the policy and the budget, then streams audio over a WebSocket to the module, which calls the engine of the use (`copilot.voice`, `chat.voice`) through `streamTranscribe`, or `transcribe` at the end for an engine without streaming. The text goes back to the composer, which sends it as typed text is sent. A recognizer on the person's device is an engine an administrator may allow, and the only one in an encrypted Chat room. Audio is never kept. Detail: [design/voice-input.md](design/voice-input.md), [decision 0025](decisions/0025-voice-input.md); packages V1 to V5 in the [roadmap](roadmap.md#voice-input).

**Today.** A1 is built ([modules/models](../modules/models/README.md)): `ModelService` behind `MODELS`; uses declared in modules' manifests (`models`) and checked at start; connections from the [provider presets](../modules/models/server/presets.ts), including language models, speech engines and DeepL with keys sealed among the workspace's secrets and shown only as set or not; a test that fetches a connection's models, with capabilities from the module's catalog and an administrator's corrections; defaults by kind; each organization's model, fallbacks and switch per use; calls through the Vercel AI SDK as tasks of each connection's W14 queue, which carry no prompt, with `Retry-After` honored and every attempt recorded as usage; and Admin › Apps › AI models. Copilot and the A3 translation module consume the service. Outside assistants can also bring their own models over MCP. Voice input is built for Copilot (V1, V2), with recognition on the device and the maker's service behind an organization's switch (V4), and for Chat, with voice messages whose transcripts are their text (V3).

**Translation today.** Office asks Drive to publish a new file from the latest saved Univer snapshot. The task rechecks source and destination permissions at publication and uses a stable publication event to recover a completed copy after a retry. Models dispatches the organization's document or message use through its queue, using a language model or the DeepL adapter. Both paths accept the organization's glossary terms. With M1 installed, Chat supplies only the message the caller can currently read. The result is private to that reader. The [A3 plan](../modules/translation/PLAN.md) records the two-database tests and outstanding reference measurements.

## 28. Knowledge

*Answers KNO-001 to KNO-053 of the requirements on the organization's knowledge, AUTH-09 for search and the global search of COM-08.*

The `knowledge` module turns the workspace's content into the organization's knowledge in three layers ([decision 0031](decisions/0031-knowledge.md)). The **content index** holds passages of every module's sources, each with its `ResourceRef`, anchor and revision, searched by words and by meaning together. The **knowledge graph** holds entities and typed relations, each with its provenance, first from what modules know for certain (authors, members, mentions, owners, meetings and their minutes), later also drawn by a model. The **ontology** says what the graph may hold: a core one in `platform/core`, mapped to schema.org, extended by what each module declares in its manifest and later by the organization's own types.

Modules offer their content through a port in the core and the index follows their events on the queues; words are cut by `Intl.Segmenter` in the server, so Chinese, Japanese and Korean are searched the same on both databases. Everything lives in the workspace's database: full text and vectors with FTS5 and sqlite-vec on SQLite, `tsvector` and pgvector on PostgreSQL, the graph as tables walked with recursive queries; an outside search engine may come later as an optional service behind the same interface (decision 0016). Access is decided at query time: whatever the index narrows first, every passage, entity and relation is checked through the authorization service before it is returned or given to a model, a relation needs both its ends and a source the caller may read, and direct messages and mail are found only by those in them. Embeddings, extraction and answers are uses of the models module, under its policies and budgets.

Agents explore through ordinary capabilities on every channel, `knowledge.search`, `knowledge.entity.get`, `knowledge.entity.related`, `knowledge.ontology.describe` and `knowledge.passage.get`, which only read; acting is done through the other modules' capabilities, under the caller's delegation. Detail: [requirements-knowledge.md](requirements-knowledge.md); packages KG1 to KG3 in the [roadmap](roadmap.md#knowledge).

**Today.** The content index is built (KG1): Drive, Office and Chat offer passages through the port in the core, `knowledge.search` and `knowledge.passage.get` answer on every channel after checking each result against the caller's access, and Admin › Apps › Knowledge switches indexing by source and place. The graph is built (KG2): modules declare facts in their manifests, entities and relations are kept with their sources, and every answer is cut at query time to what the caller may read. Knowledge drawn by a model is not built (KG3), the other sources join with their modules, and the figure at ten million passages is left to the second phase ([decision 0064](decisions/0064-load-figures-wait-for-the-second-phase.md)).
