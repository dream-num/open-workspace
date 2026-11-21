# Open Workspace architecture requirements

Version: 1.2
Date: 2026-11-20
For: product, architecture, front end and back end, the Office engine, testing and delivery

Translated from the Chinese original on 2026-11-21 ([decision 0014](decisions/0014-requirements-in-english.md)). The translation changes no requirement. Supplements: [the global Copilot, the context protocol and Sites](requirements-copilot-sites.md), [globalization](requirements-globalization.md), [calls, Meet and meeting records](requirements-rtc-meet.md).

This document is for architecture review, interface design, dividing development and acceptance. The product is a pluggable workspace platform on one set of core contracts, with internal modules managed in a monorepo and business implementations put together by a Node.js server with DI. Office, Mail, Chat, Drive, Contacts, Calendar and Meet all join as modules. The capabilities modules make public all enter the one system of API, MCP and automation.

The first delivered combination focuses on Drive, Office collaboration on the Univer runtime, and operations by agents; this is the default product combination, and the platform's kernel does not require Office or Drive. Worktree is optional and off by default. Mail, chat, contacts, calendar and meetings can connect to services the customer already has, or be offered as self-hosted implementations where there is real demand.

The platform manages the configuration and running state of installed modules through one Admin module. Each module registers what can be managed through the core's configuration model and the admin contribution protocol, and the server resolves ENV, deployment, organization and personal configuration in one way. The source of a configuration, the scope in which it may be changed, its secrets and its state of effect must all be explainable.

## 1 Goals and constraints

### 1.1 Explicit product requirements

- The back end is based on Node.js.
- Internal projects use a monorepo, with the public contracts and each business module's implementation in packages of their own; a company's outside extensions may live in independent repositories.
- Office, Mail, Chat, Drive, Contacts, Calendar and the other business capabilities are all pluggable; no business module is written as a required dependency of the platform's kernel.
- Modules are aligned with each other through one core, DI on the server and a global capability registry; public capabilities that are enabled and authorized can be discovered by outside clients through the global MCP.
- Admin is a module of its own that carries the administrative capabilities every module registers; the core defines the general configuration model, and ENV, deployment configuration and the configuration of each scope have clear rules.
- Companies can customize the interface, business processes, models and system integration, with fewer changes to the main repository.
- Accounts, organizations, Drive and resource permissions are supported, using suitable public standards.
- NAS deployment and Nextcloud integration are supported, with a clear statement of who manages the source files and their permissions.
- Worktree is optional and off by default. Everyday editing and operations by agents do not require creating a branch.
- Standalone use, embedding in a company's applications, and installing a company's applications in the workspace are all considered.

### 1.2 Requirements and implementation proposals are told apart

The above are the product's direction and constraints. The default roles, interface names, priorities and combinations of technology proposed in this document are for this architecture review and do not mean the code is implemented. PostgreSQL, a modular monolith, an S3 adapter and the like are recommended implementations; the choices may be adjusted as long as the meaning of the requirements and their acceptance conditions are kept.

This document does not take a vendor's user numbers, revenue or the popularity of a tool as a premise of the architecture, and does not assume that every company will move its mail, chat or meetings.

### 1.3 Priorities

| Level | Meaning |
|---|---|
| P0 | Product and architecture capabilities the first deliverable version must have |
| P1 | Integration and extension capabilities for companies, completed in the next phase |
| P2 | Capabilities triggered by real customer demand, scale and evidence of performance |

P0 does not mean every Office format, every NAS brand and every enterprise connector are delivered at once. P0 must deliver the pluggable protocols and the global discovery mechanism, and concrete business modules and providers are delivered in phases. The first version must publish a support matrix of concrete formats, platforms, protocols and versions.

## 2 Product modes

**MOD-01 P0 A standalone workspace**
The default file-and-office combination offers the interface, account and organization management, personal and team Drives, file sharing, Office editing, collaboration, versions and the agent interface. It works without Nextcloud or a company portal. When other combinations are enabled, entries are shown by the modules actually there.

**MOD-02 P0 Embedded in a company's application**
The default interface and the back end's capabilities are separate. Customers can use the file picker, the editor and the related APIs in their own portal, CRM, ERP, Nextcloud or agent product. Embedding does not require opening the full workspace home page first.

**MOD-03 P0 A company extends the workspace**
Navigation, file menus, ways to open resources and business actions can be added to the default workspace. The first version delivers an example built through the public extension points.

**MOD-04 P0 The dimensions of integration are independent**
The source of identities, the source of members, the source of files, the interface entry and business extensions are configured separately. For example "the company's OIDC sign-in + the native Drive + the customer's portal + a custom approval" can be combined; these capabilities can never be required to be chosen only as a set.

**MOD-05 P0 Files are linked to business objects**
A company's business objects can be linked to file references, but the link itself grants no permission on the file. Being visible to a CRM customer does not automatically mean all its linked files are visible. Permission mapping, delegation or approval must be set up explicitly.

**MOD-06 P0 The platform's kernel is separate from business combinations**
The smallest host has module management, execution identity, the authorization entry, the capability registry and the audit it needs, and can start without Office and Drive installed. Business modules declare only their real dependencies; Office can join Nextcloud through content persistence and a host interface, without requiring the native Drive interface. The default suite is an installation combination that can be adjusted.

## 3 Architecture and module boundaries

### 3.1 Runtime structure and domain responsibilities

**ARC-01 P0 Runtime structure**
A pluggable modular monolith carrying the Node.js API is recommended, with the collaboration service and calculation workers able to run on their own. Module boundaries and process boundaries are designed separately, so that a deployment can start small and scale independently later.

| Module | Core responsibilities |
|---|---|
| Identity | Users, identity binding, sign-in sessions |
| Organization | Organizations, members, user groups, invitations |
| Authorization | Roles, resource grants, organization policy, effective capabilities |
| Platform and Applications | Core contracts, module composition, installation configuration, the global capability catalog |
| Admin and Configuration | Module management, the configuration catalog, states of effect, administrative authorization and audit |
| Drive | The resource catalog, the file lifecycle, version references, sharing |
| Office and Documents | The Univer runtime, native content, collaboration, content changes, persistence |
| Mail and Chat | The domain capabilities of mail and chat, account connections and adapters |
| Contacts and Calendar | Contacts, calendars, availability and adapters for their outside sources |
| Meet | Creating and joining meetings, and connecting their artifacts |
| Automation and Agent | Triggers, orchestration of capabilities, tasks, scheduling, approvals |
| Search and Audit | Search within permissions, tracing operations |

Business modules can be enabled separately. The concrete public interfaces and the range of supported providers are declared per version; the table does not mean that every module is completely implemented in P0.

**ARC-02 P0 Stable public contracts**
Modules work together through public service interfaces, and each owns its data and migrations. No module changes another's internal tables directly, and no client SDK depends on the server's database structure.

**ARC-03 P0 Direction of dependencies**
Shared types and schemas go in pure contract packages. The Node.js back end never brings in browser, rendering or editor interface dependencies for the sake of reusing types. Univer's own DI and plugin system are kept clearly apart from the workspace platform's extension boundary.

**ARC-04 P0 One way into execution**
The web, the HTTP API, SDKs, the CLI, MCP and background tasks share business commands and authorization logic. High-frequency OT uses the collaboration protocol and does not require every operation to become an HTTP request, but must follow the same content semantics and authorization rules.

**ARC-05 P0 Boundaries are observable**
One business operation can be linked to its request, resources, task, application and audit records. Asynchronous execution, writing back outside and saving inside each return their own state, and one vague success never hides a partial failure.

### 3.2 The monorepo and package boundaries

**MONO-01 P0 Internal projects are managed together**
Internal modules use a monorepo. `packages` holds the contracts, the platform's kernel, business modules, protocol adapters and connectors; `apps` holds the entries that start the web, the API, the collaboration service, workers, the CLI and the like. Code packages, deployed processes and a tenant's installed instances are modeled separately, and one package is not required to be one microservice.

**MONO-02 P0 Outside repositories can join**
A versioned module SDK, the public contracts and tools to verify contracts are published. A company's plugins can be built and published in independent repositories and join through a supported installation protocol, without access to the main repository's internal source. A repository's name is not itself a module's identity.

**MONO-03 P0 Dependency rules are checked by CI**
The core depending back on business implementations, clients depending on server packages, importing another module's internal repository and cyclic dependencies are forbidden. The boundaries are enforced through package exports, static checks and the dependency graph. A platform's start-up entry may depend on the implementations actually enabled and is responsible for putting them together.

### 3.3 The core and the public API contracts

**CORE-01 P0 Public models are owned in layers**
The core defines general identifiers, `ResourceRef`, `ExecutionContext`, capability descriptions, the event envelope, the general configuration and admin contribution models, standard errors and versioning rules. `DriveFile`, `MailMessage`, `CalendarEvent` and each domain's concrete configuration schemas are kept by their own contracts packages. The global catalog collects the public definitions, and the core does not import every business module.

**CORE-02 P0 Contracts can be used across runtime environments**
The public contracts have serializable inputs and outputs and runtime schemas, not only TypeScript interfaces. Pure contract packages depend on no database, HTTP framework, browser or renderer; other languages and remote modules achieve the same meaning through versioned protocols.

**CORE-03 P0 Client and server are put together separately**
The shared contracts, the client's runtime mechanisms and the server's runtime mechanisms are in layers. The table below is the recommended package boundary, and does not require every logical directory to be published as a package of its own at first.

| Kind of package | Main responsibilities |
|---|---|
| workspace-core | General models, the capability protocol, the configuration and admin contribution models, context and error conventions |
| workspace-client-core | The API client, interface contribution points, state synchronization, showing capabilities |
| workspace-server-core | DI on the server, lifecycles, the capability and configuration registries, execution and event interfaces |
| admin-contracts, admin-server and admin-client | The admin API contract, administrative orchestration and the back-office interface, consuming what modules register |
| Each domain's contracts | The domain's public models, service interfaces, and the schemas of commands, queries and events |
| Each domain's server and client | The domain's service implementation, persistence and optional business interface |
| protocol and connector | Adapters for protocols such as HTTP and MCP, and providers for outside systems |
| apps | The default installation combination, environment configuration and the composition each process starts with |

**CORE-04 P0 The workspace's core and the editor's core are separate**
The workspace's kernel and the Univer editor's kernel have a clear boundary. The runtime, commands, collaboration and file processing join through the Office module; DI infrastructure verified on the server may be reused, but Mail, Calendar or the API server are never forced to load the editor's interface.

### 3.4 Dependency injection on the server

**DI-01 P0 Interfaces and implementations are bound explicitly**
Public service interfaces and their runtime injection tokens are defined in the public package they belong to, and implementations live inside the module. Each process's start-up entry composes the providers by configuration, and nothing is matched implicitly by an interface's name. Trusted deployment extensions may replace implementations that are declared replaceable, passing the contract checks.

**DI-02 P0 Module scope and exports**
Providers are visible inside their module by default, and across modules only explicitly exported interfaces are used. Constructor injection is preferred, and business code never looks arbitrary services up in a global container at will. Missing dependencies, duplicate bindings and cyclic dependencies are detected at start, and the order of initialization and closing is explicit.

**DI-03 P0 The execution context is isolated**
Singleton services keep no mutable current user or current organization. The execution context is passed per call or task, and includes the `workspaceId`, the subject, the application, the delegation, and links to the request and the task. The context comes from a trusted session; a long-running task checks identity and authorization again when it runs, and never treats an old context as a permanent credential.

**DI-04 P0 Composition inside a process and protocols across processes are separate**
The API server, the collaboration service and workers each have their own DI container, and service singletons are valid only in their own process. Across processes, they work together through public APIs, durable tasks or messages; when an implementation is replaced by a remote one, its timeouts, retries, versions and failure behavior are declared.

### 3.5 Global capability registration and execution

**CAP-01 P0 One description of capabilities**
A capability registry collects commands, queries and events. A capability's description includes at least its module, namespaced id, version, input and output schemas, explanation, available channels, permission requirements, execution mode and behavioral constraints. Modules contribute their public capabilities explicitly, and all internal classes, methods and editor commands are never exposed automatically.

**CAP-02 P0 Defined in one place, adapted for many entries**
One public capability is carried by one business implementation. The HTTP API, SDKs, the CLI, MCP, agents and workflows call it through protocol adapters, reusing the pipeline of input validation, execution identity, authorization, idempotency and audit. Each protocol may use a different response envelope and transport, and the business meaning stays the same.

**CAP-03 P0 Registration and the catalog are unified**
Modules contribute their own definitions, and the platform checks unique ids, schemas, API versions, dependencies and public scope before building the global catalog. Adding a compliant module needs no manual edit of a central list of MCP tools or a branch of workflow actions. The global catalog is queried in one place, without moving every event payload and service interface into one huge core.

**CAP-04 P0 What can be discovered and what may be executed are separate**
Discoverable capabilities are returned by the organization's installation, enabled state, provider readiness, the client's authorization and the organization's policy. The catalog never leaks other tenants' resources or credentials. Seeing a tool's definition does not mean being allowed to operate on all resources; at execution, the target resources are resolved from the parameters and the authoritative authorization service is called.

**CAP-05 P0 The public API can evolve**
Capabilities have stable ids, explicit versions and compatibility policies, and define standard errors, paging, conditional writes, the results of asynchronous tasks and the meaning of cancelling. Protocol adapters can generate documentation and client bindings, but do not automatically generate a complete business interface. A breaking change never silently changes what existing processes or old clients mean.

**CAP-06 P0 Missing capabilities and dependencies can be explained**
Missing, unsupported, not enabled, not configured, not authorized and temporarily unavailable have explicit internal states, and are returned outside by the information disclosure policy. Business modules depend only on the contracts they really need, and when an optional integration is missing, the matching feature is disabled; calls between internal implementations are never disguised as pluggable.

## 4 Accounts and organizations

**ID-01 P0 Accounts and members are separate**
`User` is an account, `Membership` is an account's membership in an organization, and `Grant` is a resource grant. One account can join several organizations, and its membership state in each is independent.

**ID-02 P0 Administrators are responsible for membership**
Creating organizations, setting the first administrator, inviting, accepting invitations, removing and suspending members are supported. Ordinary members and guests are supported. Administrators can never get around the rules of joining by an email domain alone.

**ID-03 P0 Signing in and synchronizing members are separate**
The default way of signing in and generic OIDC are supported. SSO confirms identity, and member synchronization maintains the organization's relations. After a successful sign-in, a valid membership or a legitimate channel of outside access is still looked up.

**ID-04 P0 Identity binding is stable**
An outside identity is bound to a local account by issuer + subject. An email address can be updated and is not the only basis for silently merging accounts across identity systems. A `userId` in an outside request must be verified by a trusted session.

**ID-05 P0 Integration with a company keeps a local mapping**
After a company's identity system is connected, the members, sources, mappings and states of use this product needs are still maintained. Passwords of the company's identity system are not stored by default.

**ID-06 P1 Synchronizing the account lifecycle**
SCIM 2.0 synchronization of users, groups and memberships, suspension and source marks are supported. Suspending a member of one organization revokes their sessions and delegations in that organization, and does not unconditionally suspend the account's identity in other organizations.

**ID-07 P1 A company's identity policies**
Mandatory company SSO, controlled automatic joining, management of identity connections, account binding and emergency access for administrators are supported. SAML, LDAP and AD can join through an identity broker, and native support is decided by customer demand.

## 5 Permissions

### 5.1 The permission model

**AUTH-01 P0 Organization roles and resource roles are separate**
The organization's owner, admin, member and guest stand for administrative duties; the resource's viewer, commenter, editor and manager stand for what can be done with files. Organization administrators do not by default get to read all private files; taking over needs explicit authorization and audit.

**AUTH-02 P0 Authorization by action**
Internally, concrete actions are checked, and the interface shows roles. At least reading, editing, commenting, creating children, moving, moving to trash, restoring, deleting permanently, sharing, managing access, downloading and exporting are told apart.

The proposed default roles are below. Downloading, exporting and sharing are also limited by policy and the source system.

| Operation | Viewer | Commenter | Editor | Manager |
|---|---|---|---|---|
| Read the current content | Allowed | Allowed | Allowed | Allowed |
| Create comments | Not allowed | Allowed | Allowed | Allowed |
| Change the content | Not allowed | Not allowed | Allowed | Allowed |
| Create children in a folder | Not allowed | Not allowed | Allowed | Allowed |
| Manage the file's access | Not allowed | Not allowed | Not allowed by default | Allowed within the scope of authorization |
| Move and delete | Not allowed | Not allowed | Not allowed by default | Allowed when the source's and the target's constraints are met |
| Download and export | Decided by policy | Decided by policy | Decided by policy | Decided by policy |

**AUTH-03 P0 Folder inheritance**
A resource has one parent folder. Grants are inherited downwards by default, and additional grants to users and groups add up. P0 does not support lowering an inherited permission on a child; sensitive content goes into a separate restricted Drive or container. Restricted folders later need their inheritance boundary defined on their own.

**AUTH-04 P0 The source of authorization can be explained**
Effective permissions are returned with their sources, telling apart the organization, the Drive, the parent folder, direct sharing, groups and outside links. Removing a parent's grant does not automatically remove a child's own grant; the interface never lets an administrator believe all access has been revoked when it has not.

**AUTH-05 P0 The scope of sharing is clear**
Sharing with named members or guests is supported, with a way to revoke it. Sharing one file does not expose its parent folder or sibling files. Resharing does not mean managing the whole ACL. Anonymous links are proposed for P1, off by default; once explicitly enabled they have a lifetime and restricted roles.

**AUTH-06 P0 Several constraints are intersected**
Effective actions are limited together by the resource permission of a legitimate subject, the organization's policy, the application's delegation, the task's scope and the session's constraints. For outside mounts, the source system's current permissions must also be met; local policy can only narrow the source's grants.

**AUTH-07 P0 Every entry enforces authorization**
HTTP, joining and writing in collaboration, past versions, previews, thumbnails, export, download, search, the CLI, MCP and the plugin API all check permissions. Hiding a button never replaces the back end's check.

**AUTH-08 P0 Where a revocation takes effect**
Local permission changes and content commits are coordinated at an explicit version or transaction boundary, and sessions and caches are invalidated actively. Writing back to an outside source is authorized by the source at that time; local temporary edits use source events, re-checking in batches or short leases, and declare the longest window before they lapse.

**AUTH-09 P0 Authorization of lists and search**
Batch permission queries or filtering by accessible sets are available. Search results, summaries, caches and RAG content are authorized before they are given to users or models, and paging is based on the authorized results.

**AUTH-10 P0 Removing members and outside links are handled separately**
After a member is removed or suspended, their membership and delegations no longer give access. An anonymous outside link is an independent channel of access; if the organization allows anonymous links, removing a member can never be claimed to have revoked every access link on the internet.

**AUTH-11 P0 Capabilities are expressed in one way**
Action capabilities such as `canRead`, `canEdit`, `canCreateChild`, `canMove`, `canDelete`, `canShare` and `canExport` are offered to the front end and to integrations. Unknown and unsupported can never be mapped to allowed. The permission engine's implementation can be replaced, but never changes the public meaning.

**AUTH-12 P1 Conditional and approval policies**
Data classification, approval of outside sharing, the scope of model use, guest policies and restricted folders can be added. A `PolicyExtension` can only add restrictions; replacing the authoritative authorization back end completely needs the deployment administrator's control and a verification of consistency.

**AUTH-13 P0 Every domain uses the one authorization entry**
Each module registers its resource types, permission actions and how its resources are resolved, and runs its domain checks through the one authorization entry. A `ResourceRef` carries the organization, the type and a stable identity; a reference to an outside source also carries the connection and the source's identity. Mail, chat, contacts and calendars keep their own meaning of authorization and are not forced into folder inheritance. The permission list a module declares only describes requirements and never replaces checks at runtime.

### 5.2 Requirements on implementing permissions

P0 recommends one `AuthorizationService` with authorization relations in PostgreSQL. Organization roles use RBAC, files use resource ACLs with parent and group relations, and policies use conditional constraints. This is the product's own authorization model and is not claimed as a general permission standard of Google or Nextcloud.

When an implementation such as OpenFGA joins later, the single source of truth, handling of double writes, consistency of revocation and regression of the migration must be settled. An old grant synchronized asynchronously can never be the basis for letting something through after a revocation. Batch checks, explanation of permission sources and capability queries are stable interfaces.

## 6 Drive and files

**DRV-01 P0 Stable resource identity**
There is one `resourceId`, which renaming and moving within the same Drive do not change. A `documentId` stands for an editable instance and a `revisionId` for a committed version; an ordinary attachment needs no document instance.

**DRV-02 P0 Personal and team Drives**
A personal Drive is a member's private content space within the organization; a team Drive belongs to the organization. Its creator is audit information and does not automatically become the personal owner of the team's files. When a member leaves, there is a path to keep or hand over their data.

**DRV-03 P0 Metadata and content are separate**
The database keeps names, folders, ownership, resource types, the current version and the deletion state. Byte content is managed through `BlobStorage`, with physical keys made from stable identifiers; a user's path is never the storage identity.

**DRV-04 P0 The file lifecycle**
Creating folders, uploading, reading, renaming, moving, the trash, restoring and accessing versions are supported. Creating checks the target container; moving checks both the source and the target and re-evaluates inheritance. Moving across organizations or Drives needs rules of its own, and may stay closed in P0.

**DRV-05 P0 Extending resource types**
Sheets, documents, presentations, PDF, Board, Base and other types can register their own opener, previewer, importer and exporter. A Base's records and views keep their domain model; Drive offers only the common entry to resources.

**DRV-06 P0 Native content and Office formats**
Univer's native content is the source native documents are edited in, and Office files are import and export formats of an explicit version. The source and format information is kept, and the binary and the native snapshot never become two sources of truth that can each be written.

**DRV-07 P0 Outside references and imported copies are separate**
A mount keeps the source instance, the file id, the version and the source's permissions; an import makes a new resource managed on its own afterwards. The product shows clearly which of the two is happening. A shortcut by itself grants no permission on its target.

**DRV-08 P0 Versions and conditional writes**
Replacing an ordinary file and writing back to a source system use an ETag, a `baseRevision`, a conditional request or an equivalent lock. A conflict is never silently overwritten, and reloading, saving a copy and other ways to recover are offered.

**DRV-09 P0 Consistency through storage failures**
Uploading, the database reference, committing the version and cleaning up objects have explicit states. The temporary object is checked before commit and becomes visible to users after commit; deletion first marks logically and cleans up by the retention policy. A failed retry can never delete a version that is still referenced.

## 7 Document collaboration

**DOC-01 P0 Univer's content semantics are reused**
The browser, agents, scripts and import processing reuse the document change service. Native editing depends neither on the workspace's complete page nor on Worktree.

**DOC-02 P0 One controlled write path**
Changes from the web, the CLI, MCP and UaC go into the same pipeline of content validation, collaboration and persistence. Batch scripts that overwrite the database snapshot directly and bypass the collaboration state are forbidden.

**DOC-03 P0 Concurrency and deduplication**
The same document and its internal main editing stream have an explicit order of operations, versions and deduplication by `operationId`. Large changes check their baseline and handle concurrent changes. The collaboration sequence number and the revision users see are told apart.

**DOC-04 P0 Saving and recovery**
An operation confirmed as saved has entered persistence. A snapshot records the matching log position; after a restart or a disconnect, it can be recovered and replayed. Presence and cursors may be transient.

**DOC-05 P0 Participants have their own permissions**
Several users join the same collaborative document, but each one's reading, commenting and editing are controlled by their own current effective identity. One editor's permission can never become another participant's.

**DOC-06 P1 Scaling across instances**
Routing by document, with explicit ownership of sessions, leases, fencing, persistent order and takeover on failure. Scaling reuses the existing collaboration back end's abilities, and never relies only on sticky sessions or broadcasting messages in memory.

## 8 Worktree

**WT-01 P0 Off by default**
The default configuration is `features.worktree.enabled = false`. People and agents edit the current document directly by default, and no feature depends on branches.

**WT-02 P0 Off in the same way at every entry**
When off, the related entries are hidden, the CLI and MCP do not discover tools that depend on Worktree, and the server refuses related creating, changing and merging. Ordinary version history, comments and automatic saving are not affected.

**WT-03 P1 Explicit enabling and permissions**
The Worktree flow is offered only after an administrator turns it on. Creating, reading, changing, comparing, approving and merging are authorized separately; merging into a target still checks the target's current version and the permission to edit it, and holding a branch never lets anyone go beyond their rights.

**WT-04 P1 The lifecycle of turning it off again**
New writes to branches and merges stop; existing content stays available as permission-protected read-only viewing, export or controlled recovery. Background tasks never merge silently. Ordinary approval applications can exist independently of Worktree.

## 9 Pluggability and company customization

**EXT-01 P0 Three kinds of customization are separate**
Configuration by administrators, trusted code extensions by the deployment and independent applications of tenants are supported. A company's customization never requires maintaining a fork of the main repository over the long term.

**EXT-02 P0 Customization by configuration**
Brand, theme, navigation, application switches, templates and default models have schemas, defaults and validation. They are resolved by this chapter's rules of configuration sources, allowed scopes and hard constraints, and organization and personal configuration can never loosen the deployment's policy. Hiding a menu changes no permission.

**EXT-03 P0 Registering extensions**
An extension declares a unique id, a version, an `apiVersion`, required and optional dependencies, capability requests, a configuration schema, Admin contributions, ENV mappings, exported services, public capabilities and interface contributions. Duplicate registration, missing dependencies and incompatible versions are detected. Trusted server extensions also declare migrations and lifecycles; remote applications declare their restricted call endpoints.

**EXT-04 P0 The first extension points**
At least navigation, the file menu, resource types, ways of opening, business commands and event subscriptions. Workflow actions, agent tools, models, identity, storage and connectors use explicit interfaces, and concrete implementations join in phases.

**EXT-05 P0 Installation and authorization are separate**
A plugin being deployed does not mean every organization can use it. Each organization keeps its installed instance, enabled state, configuration, scope of authorization and credential references. The permissions requested in a manifest are an upper limit, not access to all files.

**EXT-06 P0 Trust boundaries**
In-process npm plugins are installed only by the deployment administrator and treated as trusted server code. Ordinary tenants cannot upload code into the core process. `node:vm`, worker threads and plugin manifests can never on their own be the basis for isolating untrusted code.

**EXT-07 P1 Independent applications and embedded interfaces**
Third-party applications run independently, with a restricted API and authorization of their own. Remote interfaces use an isolated origin, a controlled message interface and short-lived capabilities, and get neither the whole site's cookies nor a global long-lived token.

**EXT-08 P0 Who owns an extension's data**
A trusted extension may own its tables and migrations, and reaches other modules only through public interfaces. A remote application manages its state through the public data API or its own outside storage, and never gets the platform's database credentials.

**EXT-09 P0 The lifecycle of extensions**
Enabling, disabling, revoking, uninstalling, migrating configuration and checking compatibility are supported. Uninstalling never deletes business resources without notice; when an opener is missing, the resource type can still be recognized, and recovery or export is offered by capability.

**EXT-10 P0 Extensibility is proven by examples**
Examples of "changing the brand and the navigation", "adding a business action to a file's context menu" and "adding a company constraint" are delivered. In the first version at least one example is built with the public SDK, and still passes the contract checks after an upgrade.

**EXT-11 P0 Loading modules and enabling them per organization are managed separately**
The deployment decides which trusted code may be loaded into the process, and organization administrators decide enabling, configuration and authorization within what is allowed. The states installed, ready, disabled and upgrading enter the capability catalog. After disabling, new calls stop, and related tasks are paused or cancelled as declared; outside side effects that already happened, such as sent mail, can never be described as rolled back. An installation that needs a restart or a rebuild says so, and hot loading of arbitrary npm packages is not promised.

### 9.1 The Admin module

**ADM-01 P0 One administration module**
Admin is a platform module of its own, offering an administration API and a replaceable back-office interface, covering installing modules, starting and stopping them, configuration, connections, permission policies, running state and the entry to audit. The platform's administration API can run without the Admin interface, Office or Drive; a deployment may use the CLI or its own interface to manage the same capabilities.

**ADM-02 P0 Each module registers its admin contributions**
Each module describes its configuration groups, form hints, administrative actions and optional dedicated pages through a general `AdminContribution`, injected into Admin through the registry and DI. Simple forms are generated from the configuration schema and safe interface metadata, and complex administrative logic is still implemented by the domain module. Adding a module needs no change to a central Admin router and no import of its internal database model.

**ADM-03 P0 Layers of administrative permission**
Deployment administrators, organization administrators, module administrators and read-only auditors have explicit scopes of permission. Viewing configuration, changing configuration, binding credentials and rotating keys are authorized separately. Organization administrators manage only their own organization and the items the deployment allows to be changed; being able to manage a module does not mean being able to read all its mail, files, contacts or secret values.

**ADM-04 P0 The actual configuration and its source are shown**
Admin shows, by permission, each item's description, default, set value, effective value, source layer, reason for a lock, validation state, expected version and actual state of effect. For items locked by ENV or the deployment it gives a read-only explanation and guidance, and never pretends to have changed an environment variable. Secrets show only whether they are configured, an identifier or the rotation state, and their original value can never be read through the effective-configuration interface.

**ADM-05 P0 Configuration operations can be pre-checked and traced**
Pre-checking configuration, confirming differences, saving and restoring to a supported earlier version are supported. Saving uses an expected version so as not to overwrite other administrators' changes. Testing a connection is an independent, authorized action; opening or saving a form never automatically sends mail, creates meetings or causes other business side effects. The audit records the subject, the scope and a redacted difference.

**ADM-06 P0 Administrative entries reuse the execution pipeline**
The back-office interface, the administration API and the CLI share the permission and configuration services. Administrative capabilities may be registered in the global catalog, but writing configuration, starting and stopping modules and operations on keys are not exposed to outside MCP by default; where needed, an administrator opens the scope explicitly and approval policies apply. A tenant's custom administration page gets neither the global Admin session nor permission to run arbitrary code.

### 9.2 The core configuration model and its resolution

**CFG-01 P0 General configuration definitions**
The core defines general models such as `ConfigDefinition`, `EnvDefinition`, `ConfigValue`, `EffectiveConfig`, `ConfigRevision`, `SecretRef` and `AdminContribution`, and the server defines interfaces such as `IConfigRegistry`, `IConfigService` and `ISecretStore`. Business modules own their concrete fields and schemas, and Admin and the business implementations share what is registered. The general models stay serializable and depend on no form framework or database.

| Model | Key content |
|---|---|
| ConfigDefinition | Module, configuration key, schema version, value type, default, allowed scopes and ENV binding |
| EnvDefinition | ENV name, target configuration key, parsing type, conditions for being required, secret source and locking rules |
| ConfigValue | Key, scope, subject identifier, set value or SecretRef, change version |
| EffectiveConfig | Effective value or redacted state, source, constraints, expected version and applied state |
| ConfigRevision | Change set, subject, versions before and after, validation and effect results |
| AdminContribution | Group, interface hints, restricted actions, optional pages and the permissions they need |

A configuration definition also declares its visibility, read and write permissions, composition rule, validation constraints and `applyMode`. A `SecretRef` identifies a reference in the controlled secret store, and never carries a secret's original text that a front end could read. Server business modules get, through DI, a configuration accessor limited by module and execution context, which reads effective values, versions and change notifications in one way, and never merges configuration or changes the configuration store directly on its own.

**CFG-02 P0 Scopes are declared explicitly**
A configuration item declares its allowed scopes, among deployment, organization, installed module instance and user. A value is located uniquely by key, scope and subject, and installed instances and users must be bound to the right organization. A deployment field not declared as delegable can never be set by an organization or a user; a module registers configuration only under its own namespace and can never override another module's definitions.

**CFG-03 P0 Configuration sources are resolved by rules**
First the legal scopes and sources are filtered by the definition, then ordinary configuration that may be overridden is resolved in the order of the table below. A later layer can override only keys declared as overridable, and not every configuration supports every layer. The final source must be returned; objects, arrays, null values and deleting an override have explicit rules, and by default the whole value is replaced, never implicitly deep-merged.

| Source layer | Resolution rule |
|---|---|
| Module default | Published by the module and validated by the schema |
| Deployment configuration file | Provides deployment defaults and controlled bindings |
| Deployment ENV | Overrides the deployment file's value for the same key, converting types as declared |
| Organization configuration | Overrides only fields that may be delegated and are not locked |
| Installed instance configuration | Applies to a given module or connection instance of this organization |
| User preference | Only personal settings explicitly allowed |

ENV is not unconditionally the highest layer of every tenant's configuration. An ENV value that lower layers may override is a deployment default; an ENV value locked by its definition or by policy cannot be overridden below, and Admin should explain the source and the reason for the lock.

**CFG-04 P0 Hard constraints and preferences are composed separately**
Deployment policies, organization permission policies and personal preferences are handled by the meaning of their fields. Constraints such as forbidding outside sharing, the allowed range of models and data residency can never be opened up by a lower layer's true or a wider list. Policy fields explicitly define intersection, upper-limit or refusal rules, and are not handled by the ordinary order of overriding. Writing configuration beyond its bounds is refused with the reason, and never quietly saved as a value that only seems effective.

**CFG-05 P0 Secrets and ordinary configuration are separate**
Passwords, access tokens, model keys and database credentials are managed through `SecretRef` or controlled start-up input. Once written, a secret's original text never comes back through configuration reads, exports, validation errors, logs, audits or events. Rotation has permissions and versions, rolling back ordinary configuration never automatically restores an old key that lapsed, and only authorized server execution paths resolve secrets.

**CFG-06 P0 Saving and taking effect are expressed separately**
Configuration declares a mode of taking effect such as `live`, `jobBoundary` or `restart`, and defines the expected version and the version each process actually applied. Dynamic updates propagate through persistent change events and invalidation, and instances that fall behind can be diagnosed; key limits use a check of the current version or an explicit short lease, and stop the related operations beyond the declared window. Long-running tasks may fix ordinary parameters, but permissions and security switches must be checked again by the current state.

**CFG-07 P0 The server validates in one place**
Before saving, type, range, required, cross-field, dependency and provider-ability checks are run; checks on the client only improve the experience. JSON Schema annotations such as `default`, `readOnly` and `writeOnly` do not automatically provide default filling, authorization or confidentiality; the configuration service enforces them. Changes to several fields are submitted as an atomic change set; saving configuration does not mean every instance has applied it.

**CFG-08 P0 Configuration versions and the module lifecycle**
Configuration schemas and migrations are managed by module version. Compatibility is verified before an upgrade, and deprecated fields carry migration hints; after disabling or uninstalling, protected configuration and its history are kept, never silently lost or wrongly applied to another module. Old configuration of a module that is not loaded is never run as current, verified configuration. Backups cover how configuration versions and the secret references they need are restored together.

### 9.3 ENV and deployment configuration

**ENV-01 P0 Start-up input is managed in one place**
At start, an `EnvLoader` reads environment variables by the `EnvDefinition`s each module registered, merges the deployment file, validates, and injects the result into the configuration service. Business modules, routes and interfaces never read `process.env` directly here and there. Variables the runtime itself uses, such as Node.js's, are kept apart, and the platform never rewrites their standard meaning.

**ENV-02 P0 Names and type conversions can be verified**
Platform variables use one prefix and the module's namespace; the examples use `UVW_`. They never collide, and unknown `UVW_` keys are never accepted without a warning. The conversions of boolean, number, enumeration, URL and array, and the meaning of an empty string and of a missing value, are explicit; the string false is never taken as true for being a non-empty string. When an enabled module lacks required configuration or a field is invalid, start-up or that module's readiness check fails with a redacted location.

**ENV-03 P0 Start-up configuration and runtime configuration are separate**
The database, listening address, main domain, secret store back end, the loading of trusted code and other basic configuration are controlled by the deployment, and usually need a restart or a rolling update. An organization's brand, installed modules' settings and user preferences are managed through Admin as declared, never by changing the process's ENV. Admin saves configuration values in the database, and never writes arbitrary host files or fakes a hot update of ENV.

The following are examples of names and responsibilities; the actual fields are published with the versioned definitions and the deployment documentation.

| ENV example | Purpose and boundary |
|---|---|
| UVW_DEPLOYMENT_ENV | A deployment label such as development, test, staging or production; not a tenant or permission identifier |
| UVW_PUBLIC_BASE_URL | The platform's outside address, which affects callbacks and outside links; deployment-level configuration |
| UVW_DATABASE_URL | The server's database connection; a secret start-up input that never enters Admin as its original value or the browser |
| UVW_AUTH_REGISTRATION_ENABLED | The switch for self-registration; if the deployment locks it off, organization settings cannot open it |
| UVW_SECRET_PROVIDER | Chooses an allowed secret store implementation, bound by the deployment's entry |

**ENV-04 P0 Secret input is isolated from front-end configuration**
Production credentials can be provided by a controlled environment, mounted secret files or a secret management service. If the `KEY_FILE` form is supported, it is declared key by key, its sources limited, and it is refused when set together with `KEY`; arbitrary configuration values are never read as file paths. The front end receives only effective configuration explicitly allowed to be public; a build tool's public prefix is reviewed too, and the whole ENV is never injected into the browser.

**ENV-05 P0 First initialization and emergency administration**
The first deployment sets up the first administrator through a deployment-side command or a one-time initialization credential; afterwards the initialization entry lapses, and later starts neither create it again nor raise privileges. Turning registration off does not stop authorized administrators from inviting members. Changes to company SSO and administrative configuration have a controlled recovery path, and no fixed default password or long-lived super token is written into an ENV template.

**ENV-06 P0 Examples and verification of deployments**
A `.env.example` without real secrets, examples of deployment configuration and explanations are delivered, covering field types, defaults, required conditions, the scope in which they may be changed, redaction and modes of taking effect. `NODE_ENV` and the business deployment label are told apart, the loading order of local `.env` files is fixed, and real credentials are never committed. CI verifies that the examples match the currently declared schema, and unknown keys, deprecated aliases and incompatible configuration can be located.

## 10 Providers and connectors

| Interface | Responsibility | Must not be confused with |
|---|---|---|
| IdentityProvider | Confirming identity and signing in | Deciding file permissions directly |
| BlobStorage | Saving and reading bytes | Managing organizations, folders and per-user ACLs |
| DriveProvider | Outside folders, files, versions and effective capabilities | Turning an outside source into a local copy that can be granted at will |
| EditorHost | Setting up opening and saving sessions in an existing system | Accepting user and permission parameters that are not verified |
| PolicyExtension | A company's additional constraints | Widening the source system's grants |
| ModelProvider | Choosing and calling models | Giving an agent access to files |
| WorkflowBackend | Durable steps, approvals and recovery | Assuming every implementation has the same execution guarantees |

**CON-01 P0 Declaring abilities**
A connector declares what it supports among reading, writing back, conditional writes, locks, versions, share management, event subscriptions and atomic moves. When an ability is missing, the matching operation is disabled, or offered explicitly as a copy or an import; success is never simulated.

**CON-02 P0 One authoritative source**
Each mount states the authoritative source of the resource's identity, the content version and the permissions. Local caches, indexes and temporary copies can never override the source's refusal.

**CON-03 P0 Mapping identities and credentials**
Source users and local identities are bound explicitly, and source credentials stay in controlled storage on the server. A user's permission is never inferred from the same user name or from an administrator's service account alone.

**CON-04 P0 Verifying provider contracts**
Each implementation passes one set of behavior tests, and its differences are published. When an implementation is replaced, permissions, versions and failure semantics are verified, and full compatibility across systems is never promised from changing configuration alone.

## 11 NAS

**NAS-01 P0 NAS as storage**
A local directory owned by the application and an object storage adapter are offered. Folders, accounts and permissions are managed by the workspace, and installing Nextcloud first is not required. CPU architecture, database and resource requirements are declared.

**NAS-02 P1 Connecting existing shared drives**
Existing SMB, NFS or WebDAV directories join through a `DriveProvider`. Controlled read-only access or import comes first; keeping the original ACLs requires explicit identity mapping and authorization by the source.

**NAS-03 P0 The boundary of a service account**
A service account being able to read a shared drive does not mean every user can. The application's own data directory never lets outside programs change internal files directly, bypassing versions and locks.

**NAS-04 P1 An existing Nextcloud is reused first**
When a customer already manages its NAS through Nextcloud, joining through Nextcloud is preferred, reusing its users, sharing and outside storage. Each NAS brand's abilities are as the test matrix shows.

## 12 Nextcloud

**NC-01 P0 The integration contract and a prototype**
An adapter protocol for Nextcloud's source identity, files, effective capabilities, versions and editing sessions is defined, and an open, read-only prototype is delivered. Complete production write-back is P1, enabled after permissions, formats and conflicts are verified.

**NC-02 P1 Two entries**
Clicking "Open with Univer" in Nextcloud, and mounting Nextcloud in the workspace, are both supported. The two entries reuse the source access adapter, and users need not move files or rebuild shares.

**NC-03 P1 A choice of integration**
Where the target version has AppAPI, an ExApp may register menus and interfaces; where native Direct Editing, mobile or version compatibility calls for it, a light PHP integration layer is used. The Node.js core stays one.

**NC-04 P0 Permission mapping keeps the source's meaning**
WebDAV handles file access, and the OCS Share API the sharing operations needed. Nextcloud's bit masks are converted only inside the adapter. Read does not automatically mean export, Share does not mean managing the ACL, and unknown abilities are never let through by default.

**NC-05 P1 Editing sessions and saving**
A session is bound to the source instance, the source user, the file id, the abilities, the version and a lifetime. The same source file enters the same collaborative document, with each participant authorized on their own. Saving is conditional, through a supported file interface, and never changes Nextcloud's data directory or database directly.

**NC-06 P1 Conflicts and lapses**
When the source version changes, overwriting is prevented. Writing back to the source must be authorized at that time; the window in which a local editing session lapses is explicit. When permissions cannot be checked again, new content writes stop, and an unavailable source never falls back to an old cache that allowed it.

**NC-07 P1 Saving states users can see**
"The Univer editing state is persisted" and "saved back to Nextcloud" are told apart. On failure, recoverable content is kept and everything is never shown as saved. Format compatibility and conversion losses are verified with concrete files.

## 13 Agents, MCP and global automation

### 13.1 One way of execution, and delegation

**AG-01 P0 One entry to capabilities**
Built-in and outside agents use the globally registered commands, queries and permission interfaces, covering the business modules actually enabled. The CLI and MCP call the same business implementation through protocol adapters, never write the database directly, and never set up a separate agent-only write path that could bypass authentication.

**AG-02 P0 The scope of delegation**
An agent's effective permissions are limited together by the user's current permissions, the application's scope, the task's resources and operations, and the organization's policy. Ordinary agents never use a super account that can act for any user.

**AG-03 P0 The execution identity can be traced**
The actor, the user acted for, the client, the delegation, the task, the resource and the target version are recorded. The subject is derived from the verified session and can never be named freely by the client.

**AG-04 P0 Long tasks are authorized again**
Before a task retries, resumes, reads new resources or writes back, the current authorization, the target version and the feature switches are checked. After a user's authorization or an application's installation is revoked, existing tasks keep no permanent access.

**AG-05 P1 Tools and models can be extended**
Companies can configure a model gateway, local models and custom tools. Tools run through public interfaces, and model credentials are kept only on the server. Content read is filtered by authorization before it enters a model.

### 13.2 The global MCP

**MCP-01 P0 One entry from outside**
The platform offers a global MCP entry that collects the module capabilities the current deployment and organization allow to be exposed. Outside clients discover tools after connecting and being authorized, without configuring an MCP server per internal package. A company may also offer several entries by deployment or permission boundary, reusing the same registration and execution system.

**MCP-02 P0 Discovered by state after installation**
Once a module is loaded, enabled by the organization, configured and connected, and the caller is authorized, its capabilities declared as available to MCP enter the tool list. Modules not installed or disabled do not appear in the list. Having a tool-level scope does not mean having permission on the target mail, calendar or file.

**MCP-03 P0 Authentication and authorization per call**
HTTP MCP uses the authorization mechanism the target protocol version supports, and verifies the token's audience, organization boundary and subject. An OAuth scope is the upper limit of an application's abilities, and resource authorization happens at the call. The back end uses its own controlled credentials for source systems, and never passes the token a client presents to the platform on to a mail server or Nextcloud.

**MCP-04 P0 Changes of capabilities and old calls**
The tool list is updated as modules start and stop and configuration and authorization change, with list-change notifications by the negotiated protocol. Catalog caches have an explicit invalidation policy; when a client has not refreshed or subscribed to notifications, old tool calls must still be refused by the server. Running tasks check the installation and authorization state at their next controlled point of execution.

**MCP-05 P0 Tool schemas and result contracts**
Tool names, descriptions and input and output schemas are mapped from the public capability definitions, keeping the meaning of errors, paging, versions and asynchronous tasks the same. Tool execution reuses the global command or query pipeline. Side effects such as sending messages, deleting and managing access are marked clearly, and follow the confirmation or approval rules a company sets.

**MCP-06 P0 Naming and managing a large catalog**
Tools use stable module namespaces, such as `mail.message.send` and `calendar.event.create`, handling conflicts and deprecation. The full tool list supports the paging the protocol defines, in a stable order. A tool that searches capabilities by domain may also be offered, but every outside client can never be required to implement a non-standard discovery protocol.

**MCP-07 P1 Optional resource and prompt contributions**
Modules may explicitly contribute MCP resources, resource templates and prompts, each with its own permissions and lifecycle. Installing a module does not mean publishing it to the internet's public MCP Registry; public distribution is a separate act of publishing. The production compatibility range is declared after testing by client, transport and protocol version.

### 13.3 Automation across modules

**AG-06 P0 Automation shares the capability catalog**
Flow actions, conditional queries and event triggers come from the global registry. P0 uses two enabled modules, or an example module clearly marked as such, to verify that an event triggers a task that calls another module's capability, without changing core routes. Complete cross-system flows of mail, contacts, calendars and chat are delivered with the P1 scope of integration.

**AG-07 P1 Durable flows and module dependencies**
Orchestration across modules such as "receive a mail, look up the contact, make a document, save the file, create a calendar event, send a chat notification" is supported. A flow declares the capabilities and versions it needs, and keeps step states and idempotency ids. When a module is missing, disabled or disconnected, the state is explicit, and after recovery permissions and input versions are checked again.

**AG-08 P0 The identities of a user's automation and an organization's are separate**
A flow delegated by a user runs with the user's current permissions; an organization-level flow uses a separately authorized service principal and resource scope. The creator, the executor and the approver are recorded separately, and an administrator installing a flow never gets access to all business data by that. Passing a resource reference between steps never passes permissions on automatically.

## 14 Pluggable business modules

Office, Mail, Chat, Drive, Contacts, Calendar and Meet use the same module registration protocol, and business contracts and provider implementations are versioned separately. A module may have its own optional interface, or be used only through the API, MCP or workflows.

| Module | Domain responsibilities | How it combines |
|---|---|---|
| Office | Editing and processing documents, sheets, presentations and the like | Can use native resources or an outside host |
| Drive | Folders, files, versions and sharing | Can use native storage or an outside file source |
| Mail | Mailboxes, querying mail, drafts and sending | Can connect to the customer's existing mailbox |
| Chat | Conversations, messages, notifications and bots | Can connect to the customer's existing enterprise IM |
| Contacts | Contacts, contact information and sources | Can be linked to business objects; not the same as organization members |
| Calendar | Calendars, events, availability and invitations | Can be linked to meetings and file references |
| Meet | Creating and joining meetings, and their artifacts | Can be configured independently of Calendar |

**COM-01 P0 Communication capabilities are decoupled from the core**
The default file-and-office combination works without a mail server, enterprise IM, calendar or meeting service. The platform keeps the feedback it needs on installation, permissions and task states; Office comments, mentions and notifications are provided by the matching modules. When only other business modules are enabled, Office and Drive are not required either.

**COM-02 P1 Connecting mail**
The supported API of the customer's existing mailbox is connected first, with IMAP and SMTP compatibility by ability. The system's notification mailbox and the authorization of users' personal mailboxes are told apart. P0 does not develop a complete mail server.

**COM-03 P1 Connecting chat**
By customer demand, enterprise IM notifications, file cards, bots, approvals and agent entries are supported. A communication platform receiving a message does not automatically get permission on the linked files.

**COM-04 P1 Connecting meetings**
Creating or joining meeting links, linked files, minutes and recording artifacts are supported. Meeting identity, eligibility to attend and file sharing are handled separately.

**COM-05 P2 Self-hosted combinations**
Where there is a need for an intranet or for data sovereignty, verified self-hosted chat, meeting or mail components are supported. The components can be replaced, are delivered by service provider and deployment tier, and never become a required dependency of every customer's first installation.

**COM-06 P1 The contacts module**
Querying, maintaining and deduplicating contacts and mapping their sources are supported, with read and write abilities declared by the actual provider. Contacts and the company's members are modeled separately; someone being in the address book does not mean they can sign in or access the organization's resources. Authorization is checked before contact information is given to a model or another module.

**COM-07 P1 The calendar module**
Querying calendars, creating and updating events, availability and invitations are supported, with explicit time zones, recurrence rules, event versions and the provider's supported scope. A meeting invitation does not automatically grant permission on linked files. Read-only calendars, free and busy visibility and visibility of details are expressed separately, and receiving a notification never widens authorization.

**COM-08 P0 Module protocols and provider abilities are separate**
Each business module declares a standard service contract, and providers declare the operations, permissions, events, synchronization and failure semantics they actually support. When the service provider is changed, contract verification runs, and missing abilities close the matching actions. Global search collects authorized results by module, and never assumes all business data is kept in Drive.

## 15 Standards and public protocols

| Domain | Specification | Scope and phase of adoption |
|---|---|---|
| Sign-in | OpenID Connect | P0: company sign-in and identity binding |
| Application authorization | OAuth 2.0 and the practices of RFC 9700 | P0: a mature delegation mechanism; P1: the complete experience of authorizing third-party applications |
| Member synchronization | SCIM 2.0, RFC 7643 and 7644 | P1: the lifecycle of a company's members |
| Native API | REST and OpenAPI | P0: the product's public interface, not claimed as a unified Drive standard |
| Agent integration | Model Context Protocol | P0: global tool discovery and calls; P1: optional resource and prompt contributions |
| File interoperability | WebDAV, RFC 4918, and HTTP conditional requests | P0 and P1: the supported subset and test results stated explicitly |
| Permission management interface | WebDAV ACL, RFC 3744 | P2: by client and company demand |
| Enterprise content repository | CMIS 1.1 | P2: adapted when a customer clearly needs it |
| Interoperating with editor hosts | WOPI | P2: implemented by host compatibility needs |
| Event envelope | CloudEvents | P0: one description of events; reliable delivery implemented separately |

**STD-01 P0 The boundaries of specifications are clear**
OIDC does not replace member synchronization, an OAuth scope does not replace a file ACL, WebDAV file access is not complete WebDAV ACL, and WOPI is not a complete Drive.

**STD-02 P0 Compatibility claims can be verified**
Versions, supported operations, authentication methods, formats, errors and limits are declared to the outside. "Refers to a specification" is never written as "fully compatible".

## 16 Events and workflows

**EVT-01 P0 Events after commit**
Changes of local business state and permissions are committed with the outbox in the same database transaction, and a worker delivers afterwards. An event includes the event id, the organization, the module, the resource, the version, the execution identity and the request it relates to, and by default carries references and the metadata needed. Changes in an outside source are confirmed by the subscription or polling the connector supports, with explicit order, duplicates and synchronization delay; a write at the source is never described as part of a local database transaction.

**EVT-02 P0 Retries and idempotency**
Delivery is designed as at least once, with deduplication, backoff, retries, a failure state and replay. The event format does not by itself bring reliability; outside side effects are never assumed to happen exactly once globally.

**EVT-03 P0 Synchronous policy and asynchronous flows are separate**
Short validations can run through controlled hooks, and complex outside approvals never hold a long database transaction. A company's hooks never bypass basic authorization, and their timeouts and error behavior are explicit.

**EVT-04 P1 Durable workflows**
Approvals, scheduling and tasks across steps keep their input versions, states, cancellation and results. Long flows check authorization again after they resume. An independent workflow service is evaluated when complex replay and compensation needs appear.

**EVT-05 P0 Global event registration and subscription**
Each module defines namespaced and versioned business events in its own contracts package, and the platform validates, discovers and routes them in one way. Events made public to workflows or outside applications are authorized per organization, and replay checks the scope of access too. High-frequency OT and cursor events stay in the collaboration pipeline, and committed versions or change summaries are published as the business needs.

**EVT-06 P0 Order, and controlling automation loops**
Events record a `correlationId`, a `causationId`, the source capability and the flow's execution id. Resources that need order use verifiable versions, and the events of all modules are never assumed to be globally ordered. Triggers support source filters, duplicate suppression and run limits, so that a flow cannot be triggered again without end by events it produced itself.

## 17 Data and non-functional requirements

**NFR-01 P0 Tenant isolation**
Requests, resources, tasks, caches and indexes have an explicit `workspaceId`. Global identity tables are separate from tenant data, and constraints across tables prevent references across organizations. Database RLS may be a second layer of constraint, and does not replace business authorization.

**NFR-02 P0 Keys and sessions**
Service credentials, model keys and source system tokens never enter the browser or public events. An embedded session is limited to a subject, resources, actions, an audience and a lifetime. The database connection pool never keeps the previous tenant's context.

**NFR-03 P0 Isolation of resources and failures**
Import and export, model calls and heavy calculation never hold the API's event loop for long. Long tasks have timeouts, cancellation, a concurrency limit and a traceable state. A failing extension never damages committed core data.

**NFR-04 P0 Backup and recovery**
Backups cover consistent references between the database, file objects, snapshots and the collaboration log. Recovery is rehearsed, and after recovery files, versions, ACLs and editing state are usable.

**NFR-05 P0 Performance targets can be measured**
Baselines for file lists, batch authorization, opening documents, collaboration delay, export, search and connector write-back are set. Scale, P95, recovery time and quotas are settled in the performance review; this document presumes no user numbers or throughput promises that were not measured.

**NFR-06 P0 Deployable and upgradable**
Instructions for a light private deployment and an enterprise deployment, version migrations, the compatibility range and failure diagnosis are provided. Few components are required by default, and outside identity, search, queues and model services join as needed.

**NFR-07 P0 Audit coverage**
Sign-in administration, membership changes, authorization, outside sharing, content changes, exports and agent operations are recorded. The actual executor, the user acted for and the application are told apart. Access to audit records is itself controlled by permissions.

**NFR-08 P1 Smooth upgrades**
Resource schemas, the platform API and the extension API have versions and compatibility policies. A failed migration can be located and recovered; uninstalling or connections from old clients never lose data silently.

## 18 Core data concepts

These are logical entities; one table per row is not required.

| Entity | Key content |
|---|---|
| User and Identity | The account, the outside issuer and subject |
| Workspace and Membership | The organization, the member's state, roles, how they joined |
| Group and GroupMember | User groups, members, the source of synchronization |
| Drive and Resource | Personal or team ownership, folders, types, stable ids |
| Grant and ShareLink | Subject, action or role, resource, source of the grant, lifetime |
| Document and Revision | The native document, the persistent operation position, snapshots and version references |
| Installation and Configuration | The plugin version, the organization's enabled state, configuration and scope of abilities |
| ConfigDefinition and EnvDefinition | Configuration types, scopes, ENV bindings, constraints and modes of taking effect |
| ConfigValue and EffectiveConfig | Set values, the final source, the reason for a lock and the applied state |
| ConfigRevision and SecretRef | Redacted change history, secret references and rotation |
| AdminContribution | A module's administration groups, form hints, administrative actions and optional pages |
| ModuleManifest and CapabilityDefinition | The module contract, dependencies, public actions, queries, events and schemas |
| ProviderBinding | The service implementation chosen per deployment or organization, its connection and declared abilities |
| ResourceRef | A reference across modules, carrying the organization, the resource type and a stable identifier |
| MailMessage, Contact and CalendarEvent | Each domain's own data model, versions and outside sources |
| SourceConnection and SourceRef | The outside instance, file id, version, identity and credential mapping |
| Delegation and Task | The user's delegation, the scope of resources and actions, task states |
| WorkflowDefinition and WorkflowRun | The capabilities and versions needed, triggers, steps and execution identity |
| Outbox and AuditEvent | Event delivery, execution identity, changes and audit |

## 19 Delivery in phases

| Phase | Focus of delivery |
|---|---|
| P0 A usable foundation | The monorepo, the layered core, DI, the global API and MCP, Admin and configuration registration, ENV validation, an example of an event trigger; the default combination delivers identity and members, the native Drive, Office collaboration, the CLI, local and S3 storage, a read-only Nextcloud prototype, with Worktree off by default |
| P1 Connecting companies | SCIM, authorization of third-party applications, production write-back to Nextcloud, outside Drives, the first providers of Mail, Chat, Contacts, Calendar and Meet, durable flows across modules, enterprise policies, optional Worktree, upgrading extensions |
| P2 Scaling on demand | Deep permission adaptation of SMB and NFS, self-hosted communication combinations, CMIS and WOPI, dedicated search or permission services, complex workflows, high availability and multiple regions |

Basic read-only access to existing NAS directories can be done in P1; brand-specific ACLs, complex AD and SMB delegation and multi-protocol locking enter P2 by customer demand. Features and the range of adaptation are as the actual capability matrix shows.

Pluggable modules are a P0 requirement of the architecture, not a requirement to implement every business suite at once in P0. P0 verifies registration, discovery, execution and disabling with the deliverable Office and Drive combination and a public SDK example; P1 extends by the service providers customers actually use. Production flows across modules are as the delivered modules and contracts allow.

## 20 Acceptance scenarios

| Id | Scenario | What must be observed | Main requirements |
|---|---|---|---|
| AT-01 | A new organization without connecting company systems | Files can be created, edited and saved normally | MOD-01 ID-02 |
| AT-02 | A customer's page embeds the editor | Editing by permission works without going through the default home page | MOD-02 ARC-04 |
| AT-03 | A company SSO user who has not joined the organization | Gets no permission on the organization's files automatically | ID-03 AUTH-06 |
| AT-04 | The same account is suspended in organization A | Membership access and delegations in A lapse, and B is not suspended unconditionally | ID-06 AUTH-10 |
| AT-05 | A viewer forges an edit or export request | Refused by the concrete action and policy | AUTH-02 AUTH-07 |
| AT-06 | A single file is shared with a guest | The file can be accessed, and sibling files cannot be browsed | AUTH-05 |
| AT-07 | A file is moved into a folder with different grants | The source, the target and inheritance are checked again, and the source of permissions can be explained | AUTH-03 DRV-04 |
| AT-08 | A person and an agent edit concurrently | They share the document change pipeline, and the result converges | DOC-02 DOC-03 |
| AT-09 | The service restarts and clients reconnect | Operations confirmed as saved are recovered and not applied twice | DOC-03 DOC-04 |
| AT-10 | Worktree stays off by default | It does not appear in the interface, tools do not discover it, and the server refuses related writes | WT-01 WT-02 |
| AT-11 | Business menus and policies are added without changing the main repository | The extension example can be installed and configured, and is under the one authorization | EXT-04 EXT-10 |
| AT-12 | A tenant tries to upload a core npm plugin | It cannot enter the API's main process | EXT-06 |
| AT-13 | An application's authorization is revoked while a task is running | Later reads and writes stop, and nothing goes on depending on the old authorization | EXT-05 AG-04 |
| AT-14 | A NAS directory of its own or S3 is used | The same native Drive semantics, with permissions independent of the storage service account | NAS-01 NAS-03 |
| AT-15 | A read-only Nextcloud file is opened | Read-only and sharing limits are kept, and a forged userId has no effect | NC-01 NC-04 |
| AT-16 | Several Nextcloud users open the same file | The same collaborative document, with each person's permissions independent | NC-05 DOC-05 |
| AT-17 | An outside program has changed the source file | The conditional write-back conflicts and does not overwrite; the edits can be recovered | NC-06 NC-07 |
| AT-18 | The outside source's permission is revoked or it is unavailable | Write-back to the source is not let through, and local editing stops within the declared window | AUTH-08 NC-06 |
| AT-19 | Search and RAG hit content without permission | The content is filtered before it enters the interface or a model | AUTH-09 AG-05 |
| AT-20 | Mail, IM and meetings are all unconfigured | Core file-and-office work is usable, and communication entries are shown by capability | COM-01 |
| AT-21 | A file write succeeds but event delivery fails | The data stays committed, the event can be retried, and consumers deduplicate | EVT-01 EVT-02 |
| AT-22 | A plugin is upgraded or uninstalled | Compatibility problems can be located, and resources are not deleted silently | EXT-09 NFR-08 |
| AT-23 | Requests for resource ids and past versions across organizations | Nobody reads, writes or learns protected content beyond their rights | NFR-01 AUTH-07 |
| AT-24 | A backup is restored | Files, versions, grants and collaboration state match each other | NFR-04 |
| AT-25 | The smallest host starts without Office and Drive installed | Platform administration and the enabled non-file example capabilities are usable | MOD-06 CORE-04 |
| AT-26 | A module from an independent repository joins | It registers through the public SDK, without changing a central tool list | MONO-02 CAP-03 |
| AT-27 | A module adds a public capability | The API, MCP and automation mappings reuse the same schema and business implementation | CAP-01 CAP-02 MCP-05 |
| AT-28 | Two organizations enable different modules | Each discovers only the capabilities it is authorized for and that are ready | CAP-04 MCP-02 |
| AT-29 | A module is disabled while a client caches old tools | The list is updated, old calls are refused, and tasks stop at controlled boundaries | EXT-11 MCP-04 |
| AT-30 | A cyclic dependency is added, or a client imports the server | CI or the start-up check fails and points to the dependency out of bounds | MONO-03 DI-02 |
| AT-31 | Concurrent organization requests and background tasks | No current user or organization is mixed up, and the audit's subjects are right | DI-03 AUTH-13 |
| AT-32 | Another provider implementation is injected | The public contract holds; unsupported actions are not offered outside | DI-01 COM-08 |
| AT-33 | An example module's event triggers another module's action | Orchestrated from the registry; retries cause no duplicate side effects | AG-06 EVT-02 |
| AT-34 | Automation produces the same triggering event again | The loop is suppressed by causation ids and policy | EVT-06 |
| AT-35 | An outside contact is in Contacts | No membership is created, and no organization sign-in or resource permission is gained | COM-06 |
| AT-36 | A call to a calendar that allows seeing only free and busy | Event details are not leaked, and invitations grant no file access | COM-07 AUTH-13 |
| AT-37 | A module lacks configuration or has an incompatible version | The state can be explained, no tools that only seem usable are published, and nothing silently changes meaning | CAP-05 CAP-06 |
| AT-38 | Many MCP tools are registered and authorization changes | Paging is complete, the order is stable, and both the list and execution are limited by the current authorization | MCP-03 MCP-06 |
| AT-39 | A new module registers configuration and admin contributions | Admin discovers the configuration items automatically, the basic form works, and no central back-office route is changed | ADM-02 CFG-01 |
| AT-40 | An organization administrator changes the deployment's or another organization's configuration | The server refuses, and the admin interface does not widen permissions | ADM-03 CFG-02 |
| AT-41 | An ENV default and an organization setting both exist | Resolved by the allowed scopes, returning the accurate effective value and its source | CFG-03 ENV-01 |
| AT-42 | A lower configuration tries to open a hard constraint of the deployment | The change is refused, with the lock or policy reason | CFG-04 ADM-04 |
| AT-43 | ENV given false, an empty string or an invalid number | The meaning of types and of a missing value is explicit; no true and false confusion and no silent fallback | ENV-02 CFG-07 |
| AT-44 | Saving and reading secret configuration | It can be written or rotated, and reads, exports, events and errors never leak the original text | CFG-05 ENV-04 |
| AT-45 | Two administrators change the same configuration version at once | Saving the old version conflicts, and committed changes are not overwritten | ADM-05 CFG-07 |
| AT-46 | Configuration that needs a restart is changed | The pending state is shown, and no claim is made that every instance applied it | CFG-06 ENV-03 |
| AT-47 | Worktree is turned off, or a capability revoked, dynamically | Each instance's version can be traced, and old tasks stop the matching operations by the current limits | CFG-06 MCP-04 |
| AT-48 | A module with configuration is upgraded or uninstalled | The migration is checked, protected history is kept, and unverified old configuration is not run | CFG-08 |
| AT-49 | Registration is turned off and initialization run again | Invitations still work, and initialization neither creates another administrator nor raises privileges | ENV-05 |
| AT-50 | An outside MCP client tries to write administrative configuration | Not discoverable or callable by default; once opened explicitly, still authorized call by call | ADM-06 MCP-03 |

## 21 Parameters the review must settle

These are parameters to settle before implementation; they do not block the design of modules and contracts.

| Parameter | Current proposal or how it is decided |
|---|---|
| The first formats and Office abilities | Verified by Univer's existing support and real customer files, with a published matrix |
| The first business modules and installation combinations | P0 defaults to Office and Drive; other modules are enabled by customer need, without changing the kernel's boundary |
| The first MCP clients and protocol version | Discovery, list updates, authorization, paging and the results of long tasks verified |
| DI and monorepo tooling | Reuse existing mature foundations first, verifying server dependencies and the CI boundary rules |
| The scope of Admin and the scopes of configuration | Deployment, organization, installed instance and user told apart, with change permissions declared item by item |
| The ENV specification and the secret back end | Names, loading order, types, locked items and how keys are injected published |
| The window for dynamic configuration to take effect | Checks and propagation decided by security impact, with the applied state of multiple instances made public |
| The first Nextcloud and AppAPI versions | Target customer versions chosen, and the ExApp or thin PHP route verified |
| How long a source permission may still hold after a revocation | Decided by source events and the cost of re-checking, and published |
| Sharing defaults | Editors cannot manage access by default; anonymous outside links proposed off by default |
| Takeover by organization administrators | An explicit, audited process, with its scope and a visible notice defined |
| Retention of content and the trash | A configurable policy, set by delivery tier |
| The first communication services | Chosen by the combinations target customers already have, not every platform at once by default |
| Performance and recovery targets | Set from tests with real files, concurrency and failures |
| Back ends for complex permissions and workflows | Reviewed by scale, semantics and operating cost, without binding early |
| Paid features and the open-source boundary | Decided in product and business review, while keeping composable deployment technically |

## 22 Reference specifications

These requirements use layered protocols and treat no vendor's own Drive rules as an industry standard. Implementers check the official specifications and compatibility behavior of the target versions.

- OIDC Core: https://openid.net/specs/openid-connect-core-1_0.html
- OAuth security practices: https://www.rfc-editor.org/rfc/rfc9700.html
- SCIM: https://www.rfc-editor.org/rfc/rfc7643.html and https://www.rfc-editor.org/rfc/rfc7644.html
- WebDAV: https://www.rfc-editor.org/rfc/rfc4918.html
- WebDAV ACL: https://www.rfc-editor.org/rfc/rfc3744.html
- OpenAPI: https://spec.openapis.org/
- CMIS: https://docs.oasis-open.org/cmis/CMIS/v1.1/CMIS-v1.1.html
- WOPI: https://learn.microsoft.com/en-us/microsoft-365/cloud-storage-partner-program/rest/endpoints
- Nextcloud developer documentation: https://docs.nextcloud.com/server/stable/developer_manual/
- Nextcloud file actions: https://docs.nextcloud.com/server/stable/developer_manual/exapp_development/tech_details/api/fileactionsmenu.html
- Nextcloud WebDAV: https://docs.nextcloud.com/server/stable/developer_manual/client_apis/WebDAV/basic.html
- Nextcloud sharing: https://docs.nextcloud.com/server/stable/developer_manual/client_apis/OCS/ocs-share-api.html
- CloudEvents: https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md
- MCP tool discovery: https://modelcontextprotocol.io/specification/latest/server/tools
- MCP authorization: https://modelcontextprotocol.io/specification/latest/basic/authorization
- A reference for DI providers in Node.js: https://docs.nestjs.com/fundamentals/custom-providers
- pnpm workspaces: https://pnpm.io/workspaces
- A reference for module dependency constraints: https://nx.dev/docs/features/enforce-module-boundaries
- Node.js environment variables: https://nodejs.org/api/environment_variables.html
- JSON Schema annotations: https://json-schema.org/understanding-json-schema/reference/annotations

The links on DI and monorepo tooling explain implementation mechanisms and do not make any framework a mandatory choice. MCP should pin and test a target protocol version, and pointing to a "latest" link never claims compatibility with every client.
