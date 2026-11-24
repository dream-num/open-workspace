# What programs can do: capabilities over MCP and HTTP

How an AI assistant, an MCP client, the command line or any other program uses the workspace today. Each thing a program can do is a capability, described once and served over MCP and over HTTP from the same definition and the same implementation. How programs sign in is in [accounts.md](accounts.md#apps-and-programs); the target is in sections 7 and 15 of [architecture.md](../architecture.md).

## The endpoint

`POST /workspace-api/mcp`, served by [protocols/mcp/src/mcp.ts](../../protocols/mcp/src/mcp.ts) with the official `@modelcontextprotocol/sdk`.

- Streamable HTTP without sessions: each POST carries one request and is answered with JSON. It works the same behind a proxy or with several servers.
- It accepts only requests addressed to this machine, or with accounts to the address people open the workspace at (it checks `Host`), so a page elsewhere cannot reach it through the browser.
- By default the list shows the core tools that the caller can use. The address can select other toolsets. A tool that cannot do what was asked answers with the reason as its result; the request itself does not fail. A tool the capability leaves out of MCP, called all the same, answers with the capability's reason for leaving it out.
- Every tool carries the annotations a client decides by whether to ask the person first: `readOnlyHint` for a capability that only reads, `destructiveHint` for one that removes something for good, `idempotentHint` when calling it twice does what calling it once does, and `openWorldHint` when it reaches beyond the workspace (AGF-002).
- `tools/list` answers in pages of 50, in the order of the tools' names, with `nextCursor` while there are more (MCP-06). The cursor names the last tool of the page, so a page asked for after the list changed starts where the last one ended. A cursor the server did not hand out is refused with `-32602`.
- The list is made again for each request, from what the caller's organization has turned on and what the token allows now. Without sessions there is no stream on which to say the list changed, so the server does not offer `listChanged`; a client that kept an old list and calls a tool that went is answered with the reason, such as "Your organization has turned automation off" (MCP-04, AT-29).
- Administration (organizations' settings, members, groups, which apps may be used, turning services on and off) is not offered over MCP. An organization's administrators open it to apps with the setting "Administration over MCP" (`workspace.mcpAdministration`); each call is then still checked as the person and the grant, so a member's app sees the tools and is refused them (ADM-06, AT-50).
- With accounts turned on, a client presents a token the workspace gave it for a person (K1). Without one the endpoint answers 401 with `WWW-Authenticate` naming its resource metadata (RFC 9728), and a client that follows the MCP authorization specification registers itself, opens the consent page in the person's browser and comes back with a token by itself ([accounts.md](accounts.md#apps-and-programs)). The tools are then the person's, narrowed by what they allowed.

In an MCP client, give the address `http://127.0.0.1:3010/workspace-api/mcp`, or with accounts `<WORKSPACE_URL>/workspace-api/mcp`.

## Over HTTP

`GET /workspace-api/capabilities` answers with the catalog the caller may use: each capability's definition, its schemas, the channels it is served over and, in `leftOut`, why it is not served on the others, and whether it can run now, with the reason when it cannot. `POST /workspace-api/capabilities/<id>` runs one; the body is its input and the answer its output as JSON, or a picture. A refusal comes with a status and `{ "code", "message" }`: 400 `invalid_input`, 401 `unauthenticated`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 503 `not_configured` or `unavailable`. The routes are in the OpenAPI document at `/workspace-api/openapi.json`, served by [protocols/http/src/http.ts](../../protocols/http/src/http.ts).

A program that may send a command twice, on a connection that drops, names it with an `Idempotency-Key` header of up to 200 letters, digits and `- _ . : /`. The first call runs. For up to a day the same grant can repeat the same input to retrieve the original answer, subject to current access and the one-time credential rules below. Reusing the key with different input gives `conflict` ([decision 0021](../decisions/0021-tasks-events-and-audit.md)). Every command and every refusal is recorded in the organization's audit log, which its administrators read in Admin.

## The capabilities

Modules contribute them when they start ([platform/server-core/src/capabilities.ts](../../platform/server-core/src/capabilities.ts)), and the server keeps one catalog. Ids come from `drive.file.list`; the others take them.

| Capability | MCP tool | Does |
| --- | --- | --- |
| `recording.permission.check` | `recording_permission_check` | Checks the current caller’s permission for a named action on a call, recording, transcript or minutes |
| `workspace.status.get` | `workspace_status_get` | Says which modules run and what each can do right now |
| `workspace.module.list` | `workspace_module_list` | Lists the modules the server has, whether this deployment loaded each, the services each needs and provides, and the events it publishes |
| `workspace.module.turn` | `workspace_module_turn`, where administration is opened | Turns a service on or off for the caller's organization, as Admin › Apps › Overview does; administrators only |
| `workspace.task.get`, `workspace.task.list` | `workspace_task_get`, `workspace_task_list` | Where the caller's tasks stand: queued with their position, running, waiting for a service, retrying, done with the output, failed with the reason, cancelled |
| `workspace.task.cancel` | `workspace_task_cancel` | Stops a task: at once while it waits, as soon as it can while it runs |
| `workspace.subscription.create`, `.list`, `.get`, `.update`, `.delete`, `.rotate` | `workspace_subscription_create` and the others | Subscribes an address to kinds of event, narrowed by a resource, delivered as CloudEvents signed by Standard Webhooks; for apps and administrators ([extending.md](extending.md#outside-programs-subscriptions-and-callbacks)) |
| `workspace.subscription.test` | `workspace_subscription_test` | Sends a test delivery, as a task |
| `workspace.delivery.list` | `workspace_delivery_list` | A subscription's log of attempts |
| `workspace.event.list` | `workspace_event_list` | The organization's events after a cursor, oldest first, as the caller may read them: what a subscriber missed |
| `office.page.render` | `office_page_render` | Draws the first page of a Univer snapshot as a PNG. Offered where covers can be drawn |
| `drive.file.list` | `drive_file_list` | Lists the files and folders the caller has, their own and those shared with them, without Trash; each says whether it is the caller's and their role on it |
| `drive.file.read` | `drive_file_read` | Reads one file: an editor's file as its Univer snapshot, an uploaded text file as text |
| `drive.folder.create` | `drive_folder_create` | Makes a folder or a project |
| `drive.file.update` | `drive_file_update` | Renames, moves or stars; changes only what is given |
| `drive.file.trash`, `drive.file.restore` | `drive_file_trash`, `drive_file_restore` | Moves to Trash with everything inside; brings back |
| `drive.file.copy` | `drive_file_copy` | Copies a file with its content |
| `drive.drive.create`, `.list`, `.get`, `.update`, `.delete` | `drive_drive_create`, `drive_drive_list`, `drive_drive_get`, `drive_drive_update`, `drive_drive_delete` | Create, list, read, configure and archive Team Drives. File entries carry the optional `driveId`. |
| `drive.drive.member.add`, `.update`, `.remove` | `drive_drive_member_add`, `drive_drive_member_update`, `drive_drive_member_remove` | Manage Team Drive members and their roles. |
| `drive.access.get` | `drive_access_get` | Who has access to a file or folder: its owner, each grant with its role and the folder it comes from, the settings in effect with what limits them. Needs the right to see who has access |
| `drive.access.explain` | `drive_access_explain` | Why the caller may or may not do each thing to a file: their role, where it comes from, and for each action what draws the line |
| `drive.admin.file.search`, `.get`, `drive.admin.setting.change`, `drive.admin.access.grant`, `.revoke`, `drive.admin.file.transfer` | Where administration is opened | An organization's administrators find any file, see and change its access and settings and lock them, and hand it over, without opening it (W13). Looking is in the audit log too |
| `office.document.create` | `office_document_create` | Makes a spreadsheet, document, smart doc, presentation, smart table or whiteboard. A sheet can start with rows, a smart doc with Markdown, a document with paragraphs |
| `office.sheet.read` | `office_sheet_read` | Reads cells: a range, or everything a sheet holds. Returns values with formulas worked out, and the formulas by cell |
| `office.sheet.write` | `office_sheet_write` | Writes rows from one cell onwards. Text starting with `=` is a formula and is worked out before the answer. A sheet that is named and missing is added |
| `office.sheet.reshape` | `office_sheet_reshape` | Inserts or deletes rows and columns; adds, renames or deletes a sheet |
| `office.doc.read` | `office_doc_read` | Reads a document's text, a paragraph per line, headings marked with `#` |
| `office.doc.write` | `office_doc_write` | Adds paragraphs at the end, or replaces everything (Markdown for a smart doc) |
| `office.slide.read`, `.add`, `.change` | `office_slide_read`, `office_slide_add`, `office_slide_change` | Read layouts, elements and notes, add slides and edit or reorder them. Open editors receive the changes. |
| `office.base.read`, `.write`, `.reshape` | `office_base_read`, `office_base_write`, `office_base_reshape` | Read a smart table’s fields and records, insert or update records by id, and change the tables and fields. |
| `office.board.read`, `.add`, `.change` | `office_board_read`, `office_board_add`, `office_board_change` | Read whiteboard elements, add sticky notes, shapes and connectors, and edit or remove existing elements by id. |
| `office.document.export` | `office_document_export` | Queue conversion of the current document into a downloadable file in Drive. Follow the returned task with `workspace.task.get`, or use `office document export --wait` from the CLI. Sheets and smart tables support Excel, CSV and TSV, documents support Word, and presentations and boards support PowerPoint. The caller needs permission to export the source and add a file in the destination. |
| `organization.organization.get` | `organization_organization_get` | The organization the caller works in, its join policy and the caller's role |
| `organization.member.list` | `organization_member_list` | The organization's members with their roles and states. Not for guests |
| `organization.group.list` | `organization_group_list` | The organization's groups. Not for guests |
| `organization.group.members` | `organization_group_members` | The direct members of a group: people and groups |
| `automation.flow.create` | `automation_flow_create` | Makes a flow that runs as the caller: when an event of its starter's type happens (`files.file.created`, say, optionally only where its data has given values), it calls its step's capability with its input, `{{event.data.name}}` and the like filled from the event |
| `automation.flow.list`, `automation.flow.update`, `automation.flow.delete` | `automation_flow_list`, `automation_flow_update`, `automation_flow_delete` | The organization's flows; switching one on or off; deleting one |
| `notifications.notification.list`, `.count`, `.read`, `.remove`, `.test`, `notifications.preference.get`, `.update`, `notifications.device.register`, `.list`, `.revoke`, `notifications.status.get` | `notifications_notification_list` and the others | The caller's own notifications, each written in their language and time zone: the list with its unread count, marking read and unread, removing, a test notification; what each app may tell them, in the list and on their phones; the phones registered for push by the token of APNs, FCM or a phone maker's service, and removing one; which services are set up. Nobody reads another's ([modules/notifications](../../modules/notifications/README.md)) |
| `models.preset.list`, `models.connection.list`, `.create`, `.update`, `.remove`, `.test`, `models.model.list`, `.update`, `models.default.set`, `models.use.list`, `.update`, `models.usage.list` | Where administration is opened | Admin › Apps › AI models: connections to model providers with sealed keys, said only to be set or not, a test that fetches their models, what each model can do, the defaults by kind, each use's model, fallbacks and switch for the organization, and its usage. Connections, models and defaults are for the deployment's administrators, uses and usage for the organization's |
| `automation.connection.list` | `automation_connection_list` | The outside connections the caller may use in their flows ([requirements-agent-friendly.md](../requirements-agent-friendly.md), AGF-013): each with its id, its name, its operations with what each does and whether it writes, and whether a flow's first use waits for an administrator's approval. Never an address or a secret: a step names a connection and an operation |
| `automation.connection.call`, `automation.connection.wait` | Not tools: steps of flows | The functions `automation.connection.call:1@default` and `automation.connection.wait:1@default` of `automation.function.list`. An agent puts them into a flow's definition with `automation_flow_create` and runs it with `automation_flow_run`: a call through a connection runs as the flow's owner under the connection's rules and approvals, which need a run to apply to. `wait` gives the service an address valid once (`Workspace-Callback-Url`, and `callback.url` in the body) and the run waits until the service posts JSON there, signed with the connection's signing secret by Standard Webhooks, or until its time runs out, when the step answers `state: "timeout"`. A run that waits says so in `automation_run_get`: `state: "waiting"`, `reason`, and the step's `waiting` (`for: "approval"` or `"callback"`) |
| `identity.serviceaccount.list`, `.create`, `.update`, `.rotate`, `.revoke`, `authorization.grant.list` | Where administration is opened | Admin › Security › App access control › Service accounts ([decision 0056](../decisions/0056-service-accounts-and-consent.md)): an organization's own callers, each with a name, what it is for, who answers for it and the scopes it was given; a credential, a secret answered once by `create` and `rotate` and kept only as its hash, or a registered public key; rotation with a stated overlap the organization's setting bounds; revoking every credential, or one, at once; disabling. `authorization.grant.list` says what a person, a service account or a group was given a role on by name. A service account never calls these itself ([accounts](accounts.md#service-accounts)) |
| `automation.admin.connection.list`, `.create`, `.update`, `.remove`, `.test`, `.rotate`, `automation.admin.approval.list`, `.decide` | Where administration is opened | Admin › Apps › Connections for flows: the outside services flows may call, each with its https address, its proof (a key, signed requests or OAuth client credentials) whose secret is sealed and only said to be set, its operations, who may use it, the kinds of data it may receive and when its use waits for approval; a test with the proof; a new signing secret, answered once as `create` answers it; and the approvals flows wait for, approved or declined with a note. Every decision and every call is in the audit log, never what was sent |
| `automation.schedule.preview` | `automation_schedule_preview` | When a flow's cron schedule would run in a time zone: the next occurrences, each with its instant or with why it does not run (a time daylight saving skips, a day the business calendar does not work), and the settings left to their defaults |
| `calendar.timezone.list`, `calendar.time.resolve` | `calendar_timezone_list`, `calendar_time_resolve` | The time zones the server knows and the release of the IANA database; a local date and time as an instant in a zone, with the reason and the choices when the clocks skip it or show it twice, an instant as a local time, or the bounds of a date. Instants, dates and local times each go in their own field and form |
| `calendar.businesscalendar.list`, `.get`, `.compare`, `calendar.workingday.add`, `calendar.workinghours.save` | `calendar_businesscalendar_list` and the others | The organization's business calendars at any version; what a later version or unsaved rules would move; a date some working days on, with the version used; the caller's own working hours. Saving the organization's calendars (`calendar.businesscalendar.save`) is administration, offered here only where the organization opens it |
| `automation.run.list` | `automation_run_list` | The times flows were set off: each with its event and how it went, or why it was stopped (it set itself off, or it ran as often as it may this minute) |
| `chat.status.get` | `chat_status_get` | Whether Chat works in the caller's organization: whether a message server is set and answers. Where none is set, the only Chat tool offered |
| `chat.conversation.list`, `.get`, `.browse`, `.create`, `.update`, `.delete`, `.join`, `.leave` | `chat_conversation_list` and the others | The caller's direct messages, group conversations and spaces with their unread counts; starting one; naming and setting a space; finding and joining spaces; leaving |
| `chat.member.list`, `.add`, `.remove`, `.update`, `chat.preference.update` | `chat_member_list` and the others | Who is in a conversation and their role; adding people with the earlier messages they may read; the caller's notification level, mute, star and pause |
| `chat.message.list`, `.get`, `.locate`, `.search`, `.send`, `.edit`, `.remove`, `chat.reaction.add`, `.remove` | `chat_message_send` and the others | A conversation's timeline or one thread, where a link leads, search in what the caller may read, posting with mentions and Drive files as cards, editing, removing, reacting. `send` takes an `id` of the caller's, so that sending again posts once |
| `chat.call.start` | `chat_call_start` | Starts a call from a conversation and posts its card in the timeline, where calls are installed. A direct message rings the other person, a group conversation or a space its members, up to 15. A call that already runs there is answered instead. Join with `rtc.call.join`; the others answer with `rtc.call.answer` |
| `chat.read.mark`, `chat.unread.get`, `chat.thread.follow`, `.list`, `chat.mention.list`, `chat.notification.list`, `.get` | `chat_read_mark` and the others | Read positions of the timeline and of each thread, unread counts, followed threads, mentions and notifications |
| `chat.file.list`, `.check`, `.grant`, `chat.upload.prepare` | `chat_file_list` and the others | The files sent in a conversation; which members cannot open some files; sharing them through Drive with the conversation or its members; the Drive folder uploads to it go to. Chat's administration (`chat.admin.*`) is for Admin and the command line |
| `copilot.context.resolve` | `copilot_context_resolve` | Checks a description of what a person has open, in the workspace's context protocol: the resources they may read with names and revisions, why the others were left out, and what Copilot sees there (content, file or page) |
| `copilot.run.start`, `copilot.run.read`, `.answer`, `.steer`, `.cancel` | `copilot_run_start`, `copilot_run_read`, `copilot_run_answer`, `copilot_run_steer`, `copilot_run_cancel` | Asks Copilot something as the caller, with what is open, in a new or a continued conversation, with `input: "voice"` when the prompt is what the person said, which the conversation then marks as spoken; reads the run with its calls and its question; answers the question, says more while it works, stops it. Copilot calls only the capabilities the caller's assistant may, each checked as the caller's |
| `copilot.session.list`, `.read`, `.remove` | `copilot_session_list`, `copilot_session_read`, `copilot_session_remove` | The caller's conversations with Copilot, one with its turns, deleting one |
| `copilot.profile.read` | `copilot_profile_read` | The caller's assistant profile in effect, agent.md, with where each item comes from and the organization's policy. Changing it is for its person and the organization's administrators, over HTTP and the command line, not for MCP clients |
| `sites.home.check` | `sites_home_check` | Whether the organization has a company home the caller can open, whether it has a release to show and whether people start on it after signing in. It answers for everyone and refuses nobody |
| `sites.home.get` | `sites_home_get` | The organization's company home as the caller sees it: the Site whose published release is its page, its name, logo and colors, the navigation items the caller can open, the release shown and whether people start there after signing in. For its audience; someone outside it is refused, and an organization without one answers `not_found` |
| `sites.home.settings.get`, `sites.home.designate`, `sites.home.update`, `sites.home.navigation.set`, `sites.home.audience.set`, `sites.home.publishers.set` | Where administration is opened | An organization's administrators designate a Site as the company home, which hands it to a shared drive so that the organization owns it, and set its name, logo and colors, its navigation, who sees it and who publishes it, without a role on the Site and without changing its HTML. Each is a command of its own in the audit log (S4, [design](../design/sites.md#3-the-company-home)) |

A capability that runs as a task also takes `callback`, an https address told once, signed, when the task ends.

A program works in the organization its caller works in, and sees and changes only that organization's files ([decision 0020](../decisions/0020-organizations.md)), and of those only what its caller may: every tool asks the authorization service, by the caller's role on the file and the file's settings ([design/permissions.md](../design/permissions.md)). A file the caller has no role on is answered as not there. Giving, changing and removing access and changing a file's settings are offered over HTTP to the page's Share dialog and not to MCP clients: an assistant led astray by what a document says must not share it. Administering an organization (its members, invitations, domains, groups, settings, services and files) is offered over HTTP to Admin, and to MCP clients only where the organization opened administration to them (ADM-06).

The tools had shorter names before W2 (`files_list`, `sheet_write`); a client configured with those needs the new ones.

Capabilities that change something need the `write` scope. Drive's capabilities go by the catalog's rules in [platform/core/src/files.ts](../../platform/core/src/files.ts), the same ones the page's routes use: a project stays at the top, a folder cannot be moved into itself, the destination must exist. Renaming needs an editor's role, moving and trashing a manager's in personal storage, and adding to a folder an editor's role on it. In a Team Drive, moving content out needs a Manager or Content manager, and copying follows the Drive's ceilings and file settings; a star is the caller's own. Deleting for good is not a tool; that stays with people.

## From a terminal

The command line ([apps/cli](../../apps/cli/README.md)) is a program like any other: it signs in with a device code and calls the capabilities over HTTP with the person's token, under the same checks. In a copy of the repository:

```sh
WORKSPACE_SERVER=https://workspace.example.com pnpm cli login      # shows a code to confirm at <address>/#/device
pnpm cli drive file list --table                                    # every capability is a command of its own
pnpm cli drive folder create Plans --key plans-1                    # values fill required fields; --key is the Idempotency-Key
pnpm cli drive file update <id> --name "Budget 2027" --starred      # flags are read by the capability's input schema
pnpm cli drive folder create --help                                 # what it does and what it takes
pnpm cli files upload ./report.csv --folder <id>
pnpm cli files download <id> --to ./report.csv
pnpm cli call drive.folder.create '{"name":"Plans"}'                # the same, by id with JSON
pnpm cli capabilities                                               # what may be called here, and whether it can run
pnpm cli task <id> --wait
pnpm cli events tail                                                # the organization's events as they happen (administrators)
pnpm cli logout                                                     # takes the access back on the server
```

`login --scope "read write administer"` asks for administration as well, which only an administrator can grant. The tokens are kept in `$XDG_CONFIG_HOME/open-workspace/cli.json` (`~/.config` without it), readable by its owner alone; an access token that ran out is renewed with the refresh token. A workspace of one's own has no accounts and needs no login: without one, the commands call its HTTP API as the local person. Output is JSON unless `--table` is given, and the exit code says the kind of refusal (`pnpm cli help` lists them), so a script can tell "not allowed" from "not found".

## How documents are changed

The office module ([modules/office/server/tools](../../modules/office/server/tools/index.ts)) makes a change in a Univer that runs without a page ([headless.ts](../../modules/office/server/tools/headless.ts)). It is the SDK's standard composition for Node, with the models and the Facade the editors use and the same formula engine, so the page opens the result as it is. Markdown becomes native headings, lists and tables through the SDK's own compiler. The module reaches the files through the `Documents` port in [platform/server-core/src/documents.ts](../../platform/server-core/src/documents.ts) and knows neither the database nor the files module.

Capabilities take named inputs: rows, a range, Markdown. The server does not run code a client sends; [decision 0002](../decisions/0002-document-tools.md) says why.

A capability that reads or changes a spreadsheet or a document works on the file's unit in the collaboration service, as the editors do ([modules/office/server/collaboration.ts](../../modules/office/server/collaboration.ts)). Its change is a changeset under the caller's name, which the service orders with everyone else's and checks like a person's: someone who may only view is refused. Whoever has the file open sees the change a moment later, and Drive's content follows. On a server without the collaboration service, one started without the `exchange` module, the capability saves a whole snapshot naming the revision it read, and makes its change again on what an editor saved in the meantime, up to three times.

## A program of the organization's own

A program that works for an organization and for no person, a nightly import, a build, a team's shared agent, calls as a **service account** ([decision 0056](../decisions/0056-service-accounts-and-consent.md), [accounts](accounts.md#service-accounts)). It is the same endpoint and the same catalog: what differs is who calls. The program asks the token endpoint for a token with the OAuth client credentials grant and then calls MCP, the API or the command line with it, exactly as an app does with a person's:

```sh
curl -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials https://workspace.example.com/workspace-api/oauth/token
```

The token lasts an hour and there is no refresh token: the program asks again. The tools it is listed are those of a caller that reads and writes; the files it reaches are those it was given a role on by name, and nothing of another organization exists for it. Its changes carry its name in the audit log. Administration is listed and served for it only when an administrator gave it `administer` and the organization opened administration to programs.

## What is not there

- Changing what is in presentations, smart tables and whiteboards; they can be made and organized.
- Formatting, charts and filters in sheets. An export capability.
- Flows of several steps, with conditions and AI steps, kept as files (F1).
- Notifications that the tool list changed: they need sessions, which the endpoint does not keep.
- Approval policies for administration over MCP beyond the person's own rights (ADM-06's approvals).
- The organization's name in MCP's own server information. An app's and a service account's tokens come with `organization_id` and `organization_name` in the token endpoint's answer (AGF-030); `initialize` still names the server alone.

## Connect a client

Open **Account → Connect an AI assistant**. Copy the MCP address, VS Code configuration, or Claude Code command. Sign in to the workspace when the client requests authorization. The default address lists the core tools. Select every tool on the page, append `?toolsets=drive,office`, or use a single path such as `/workspace-api/mcp/flows` for a different list. A toolset changes discovery. The workspace checks scopes, policy and resource access on each call.

The server includes instructions and versioned Markdown skills. Read `workspace_skills_get` with `{"name":"core"}`, or run `pnpm cli skills get core` from the repository after signing in. The same skill is available through MCP resources and its skills extension. For an offline installation from a checked-out workspace with its dependencies already installed, run `npm install --offline --no-audit --no-fund --prefix <local-directory> ./apps/cli` at the repository root. Run `<local-directory>/node_modules/.bin/open-workspace login --server <workspace-url>` and then `open-workspace skills get core` using that installed command.

Send an `idempotencyKey` with a change you may retry. After an ambiguous timeout, send exactly the same change with that key. The CLI uses `--key`. Refusals carry a code, message, retry advice and any detail and next step the producer supplies. An expired MCP login gives HTTP 401 and a challenge. The CLI exits with code 3 when it needs you to log in again.

An answer longer than 100,000 characters comes with a continuation cursor for `workspace_result_continue`. Tokens are scoped to the calling account, grant and organization and expire after five minutes. Queries are re-read and checked against the original answer. Continuing a command reads its saved result only when the command supplies a separate permission check for reading it. Otherwise the tool confirms that it completed and directs the caller to a read operation. Replicas share temporary results through the workspace database. Small requested pictures are returned inline. Larger binaries have short-lived signed download addresses that require the original identity.

One-time credentials are delivered once. A receipt for an explicitly keyed credential operation records completion while omitting the credential itself. OAuth applications with different grants have separate receipts. Replaying a command checks access to its original result. For a command that cannot recheck access or returns image bytes, the receipt confirms completion and directs the caller to a read operation. If a key predates grant-scoped receipts and its grant cannot be identified, the server returns a conflict. Read the resource to confirm whether the earlier change took effect.
