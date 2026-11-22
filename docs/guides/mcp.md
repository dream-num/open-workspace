# What programs can do: capabilities over MCP and HTTP

How an AI assistant, an MCP client, the command line or any other program uses the workspace today. Each thing a program can do is a capability, described once and served over MCP and over HTTP from the same definition and the same implementation. How programs sign in is in [accounts.md](accounts.md#apps-and-programs); the target is in sections 7 and 15 of [architecture.md](../architecture.md).

## The endpoint

`POST /workspace-api/mcp`, served by [protocols/mcp/src/mcp.ts](../../protocols/mcp/src/mcp.ts) with the official `@modelcontextprotocol/sdk`.

- Streamable HTTP without sessions: each POST carries one request and is answered with JSON. It works the same behind a proxy or with several servers.
- It accepts only requests addressed to this machine, or with accounts to the address people open the workspace at (it checks `Host`), so a page elsewhere cannot reach it through the browser.
- A caller sees the tools its scopes allow and that can run now, and no others. A tool that cannot do what was asked answers with the reason as its result; the request itself does not fail. A tool the capability leaves out of MCP, called all the same, answers with the capability's reason for leaving it out.
- Every tool carries the annotations a client decides by whether to ask the person first: `readOnlyHint` for a capability that only reads, `destructiveHint` for one that removes something for good, `idempotentHint` when calling it twice does what calling it once does, and `openWorldHint` when it reaches beyond the workspace (AGF-002).
- `tools/list` answers in pages of 50, in the order of the tools' names, with `nextCursor` while there are more (MCP-06). The cursor names the last tool of the page, so a page asked for after the list changed starts where the last one ended. A cursor the server did not hand out is refused with `-32602`.
- The list is made again for each request, from what the caller's organization has turned on and what the token allows now. Without sessions there is no stream on which to say the list changed, so the server does not offer `listChanged`; a client that kept an old list and calls a tool that went is answered with the reason, such as "Your organization has turned automation off" (MCP-04, AT-29).
- Administration (organizations' settings, members, groups, which apps may be used, turning services on and off) is not offered over MCP. An organization's administrators open it to apps with the setting "Administration over MCP" (`workspace.mcpAdministration`); each call is then still checked as the person and the grant, so a member's app sees the tools and is refused them (ADM-06, AT-50).
- With accounts turned on, a client presents a token the workspace gave it for a person (K1). Without one the endpoint answers 401 with `WWW-Authenticate` naming its resource metadata (RFC 9728), and a client that follows the MCP authorization specification registers itself, opens the consent page in the person's browser and comes back with a token by itself ([accounts.md](accounts.md#apps-and-programs)). The tools are then the person's, narrowed by what they allowed.

In an MCP client, give the address `http://127.0.0.1:3010/workspace-api/mcp`, or with accounts `<WORKSPACE_URL>/workspace-api/mcp`. A person finds it, with the scopes it asks for, the command line and the apps that have access, under "Connect an AI assistant" in their account menu ([modules/identity/client/ConnectAssistant.tsx](../../modules/identity/client/ConnectAssistant.tsx), AGF-016).

### Toolsets

The address lists the tools of the toolsets it names (AGF-017, [protocols/mcp/src/toolsets.ts](../../protocols/mcp/src/toolsets.ts)): `core` when it names none, others by module or purpose, or `all`.

| Address | Lists |
| --- | --- |
| `/workspace-api/mcp` | `core`: finding, reading and writing files, documents and sheets, following a task, the skills, the rest of a cut answer |
| `/workspace-api/mcp?toolsets=core,flows` | Those, and the flows' tools |
| `/workspace-api/mcp?toolsets=all` | Every tool the caller may use |

Each tool is in its module's toolset (`drive`, `office`, `automation`, `organization`, `models`, `workspace`…, also by the names `files`, `documents`, `flows` and `people`), in `admin` when it administers, in `core` when it is on the list in `toolsets.ts`, and in any toolset its capability names in `toolsets`. A name the server does not have is refused with 400 and the names it has. A toolset chooses what is listed, never what is allowed: a tool of another toolset is called by its name like any other.

### Instructions and skills

The server tells every client its instructions on `initialize`, and serves skills by the skills extension (SEP-2640, declared as `io.modelcontextprotocol/skills`): `skills/list`, `skills/get`, and each skill's `SKILL.md` as a resource at `skill://open-workspace/<name>/SKILL.md` (`resources/list`, `resources/read`). A client that reads no skills calls `workspace_skill_get` with the name, which answers with the same bytes. The skills are `core` (the rules: find before writing, read back, keep drafts, never act unasked, and what to do with a refusal), `sheets` and `documents`; they live in [protocols/mcp/skills/](../../protocols/mcp/skills/instructions.md) and carry the server's version, put in when the server starts (AGF-018).

### Refusals an agent can act on

A tool that refuses answers with `isError`, the message and its hint as text, and the error as `structuredContent` (AGF-019):

```json
{ "code": "invalid_input", "message": "There is no sheet named \"Costs\". The sheets are: Sheet1.",
  "detail": { "fields": ["sheet"], "allowed": { "sheet": ["Sheet1"] } },
  "hint": "Read the workbook with `office_sheet_read` and the file's id alone first: it lists the sheets there are. Then use one of those names.",
  "retryable": false }
```

`detail` says what is at fault (`fields`, `allowed`, the `scopes` missing, the `resource`, its `state`), `hint` what to do next with the tools named as tools, and `retryable` with `retryAfter` whether to send the same call again and when. A sign-in that is missing or ran out is not a tool result: it is HTTP 401 with `WWW-Authenticate`, so the client signs in again (AGT-15).

### Sending a change again

Every tool of a capability that changes something takes `idempotencyKey`, 1 to 200 letters, digits and `- _ . : /`. Sent again with the same key and arguments within a day, it answers with the first answer and does nothing twice; an agent whose call timed out sends it again with the same key (AGT-16). The same key with other arguments is refused with `conflict`.

### Answers that fit

An answer longer than 100,000 characters is cut there: the result carries the first part, a note, and `structuredContent` with `truncated: true` and a `cursor`; `workspace_result_continue` with the cursor answers with the next part, until none remains (AGF-020). A query is run again for the next part and a change is answered again from its key, so nothing is done twice; an answer that changed in between is refused, to be asked again from the start. A picture over 1 MB is refused with a hint to ask for a smaller one.

## Over HTTP

`GET /workspace-api/capabilities` answers with the catalog the caller may use: each capability's definition, its schemas, the channels it is served over and, in `leftOut`, why it is not served on the others, and whether it can run now, with the reason when it cannot. `POST /workspace-api/capabilities/<id>` runs one; the body is its input and the answer its output as JSON, or a picture. A refusal comes with a status and `{ "code", "message", "detail", "hint", "retryable", "retryAfter" }`, as over MCP: 400 `invalid_input`, 401 `unauthenticated`, 403 `forbidden` or `not_enabled`, 404 `not_found`, 409 `conflict`, 412 `precondition_failed`, 429 `rate_limited` with `Retry-After`, 500 `internal`, 501 `unsupported`, 503 `not_configured` or `unavailable`. `workspace.eventtype.list` is the catalog of events beside it, with the schema of each one's data.

The description at `/workspace-api/openapi.json` ([protocols/http/src/describe.ts](../../protocols/http/src/describe.ts), X3) names each capability's operation by its id, with `x-open-workspace` (kind, effect, idempotency, how it runs, scopes), the `Idempotency-Key` of a command, its output, every refusal it can answer with and examples. Each release attaches the description of a server with every module and the definitions of the events (`scripts/describe.mjs`), and the TypeScript client generated from it ([protocols/http-client](../../protocols/http-client/README.md), [decision 0047](../decisions/0047-description-and-client-published-per-release.md)):

```ts
import { createWorkspaceClient } from "@open-workspace/client";
const workspace = createWorkspaceClient({ server: "https://workspace.example.com", token: accessToken });
const folder = await workspace.drive.folder.create({ name: "Plans" }, { idempotencyKey: "plans-2026" });
```

A command sent with the client keeps one key across its attempts, so it is sent again after no answer or a refusal marked retryable without doing anything twice (AGT-09). For a server with other modules, `open-workspace-client <address>/workspace-api/openapi.json --out workspace.ts` writes a client of its own.

A program that may send a command twice, on a connection that drops, names it with an `Idempotency-Key` header of up to 200 letters, digits and `- _ . : /`. The first call runs; the same key with the same input answers the first answer again for a day without running, and the same key with another input is refused with `conflict` ([decision 0021](../decisions/0021-tasks-events-and-audit.md)). Every command and every refusal is recorded in the organization's audit log, which its administrators read in Admin.

## The capabilities

Modules contribute them when they start ([platform/server-core/src/capabilities.ts](../../platform/server-core/src/capabilities.ts)), and the server keeps one catalog. Ids come from `drive.file.list`; the others take them.

| Capability | MCP tool | Does |
| --- | --- | --- |
| `workspace.status.get` | `workspace_status_get` | Says which modules run and what each can do right now |
| `workspace.module.list` | `workspace_module_list` | Lists the modules the server has, whether this deployment loaded each, the services each needs and provides, and the events it publishes |
| `workspace.module.turn` | `workspace_module_turn`, where administration is opened | Turns a service on or off for the caller's organization, as Admin › Apps › Overview does; administrators only |
| `workspace.task.get`, `workspace.task.list` | `workspace_task_get`, `workspace_task_list` | Where the caller's tasks stand: queued with their position, running, waiting for a service, retrying, done with the output, failed with the reason, cancelled |
| `workspace.task.cancel` | `workspace_task_cancel` | Stops a task: at once while it waits, as soon as it can while it runs |
| `workspace.eventtype.list` | `workspace_eventtype_list` | The kinds of event the modules declare, with the schema of their data and whether the organization has each one's module on |
| `workspace.skill.list`, `workspace.skill.get` | `workspace_skill_list`, `workspace_skill_get` | The skills the server gives agents, written for its version |
| `workspace.result.continue` | `workspace_result_continue` | The next part of an answer MCP cut at 100,000 characters; MCP only |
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
| `drive.source.list`, `drive.source.browse`, `drive.source.read`, `drive.source.disconnect` | `drive_source_list`, `drive_source_browse`, `drive_source_read`, `drive_source_disconnect` | The caller's own connections to outside sources of files, Nextcloud first, read-only: a folder's items with what the source lets the caller do with each, a text file's content where the source lets its bytes out, and removing a connection. Connecting one, `drive.source.connect`, takes the account's app password and is offered over HTTP only (W11) |
| `drive.access.get` | `drive_access_get` | Who has access to a file or folder: its owner, each grant with its role and the folder it comes from, the settings in effect with what limits them. Needs the right to see who has access |
| `drive.access.explain` | `drive_access_explain` | Why the caller may or may not do each thing to a file: their role, where it comes from, and for each action what draws the line |
| `drive.admin.file.search`, `.get`, `drive.admin.setting.change`, `drive.admin.access.grant`, `.revoke`, `drive.admin.file.transfer` | Where administration is opened | An organization's administrators find any file, see and change its access and settings and lock them, and hand it over, without opening it (W13). Looking is in the audit log too |
| `office.document.create` | `office_document_create` | Makes a spreadsheet, document, smart doc, presentation, smart table or whiteboard. A sheet can start with rows, a smart doc with Markdown, a document with paragraphs |
| `office.sheet.read` | `office_sheet_read` | Reads cells: a range, or everything a sheet holds. Returns values with formulas worked out, and the formulas by cell |
| `office.sheet.write` | `office_sheet_write` | Writes rows from one cell onwards. Text starting with `=` is a formula and is worked out before the answer. A sheet that is named and missing is added |
| `office.sheet.reshape` | `office_sheet_reshape` | Inserts or deletes rows and columns; adds, renames or deletes a sheet |
| `office.doc.read` | `office_doc_read` | Reads a document's text, a paragraph per line, headings marked with `#` |
| `office.doc.write` | `office_doc_write` | Adds paragraphs at the end, or replaces everything (Markdown for a smart doc) |
| `organization.organization.get` | `organization_organization_get` | The organization the caller works in, its join policy and the caller's role |
| `organization.member.list` | `organization_member_list` | The organization's members with their roles and states. Not for guests |
| `organization.group.list` | `organization_group_list` | The organization's groups. Not for guests |
| `organization.group.members` | `organization_group_members` | The direct members of a group: people and groups |
| `automation.flow.create` | `automation_flow_create` | Makes a flow that runs as the caller: when an event of its starter's type happens (`files.file.created`, say, optionally only where its data has given values), it calls its step's capability with its input, `{{event.data.name}}` and the like filled from the event |
| `automation.flow.list`, `automation.flow.update`, `automation.flow.delete` | `automation_flow_list`, `automation_flow_update`, `automation_flow_delete` | The organization's flows; switching one on or off; deleting one |
| `models.preset.list`, `models.connection.list`, `.create`, `.update`, `.remove`, `.test`, `models.model.list`, `.update`, `models.default.set`, `models.use.list`, `.update`, `models.usage.list` | Where administration is opened | Admin › Apps › AI models: connections to model providers with sealed keys, said only to be set or not, a test that fetches their models, what each model can do, the defaults by kind, each use's model, fallbacks and switch for the organization, and its usage. Connections, models and defaults are for the deployment's administrators, uses and usage for the organization's |
| `automation.run.list` | `automation_run_list` | The times flows were set off: each with its event and how it went, or why it was stopped (it set itself off, or it ran as often as it may this minute) |
| `meet.meeting.create`, `.get`, `.list`, `.update` | `meet_meeting_create` and the others | Meetings with a code people join by: for now or later, their access (open, trusted, restricted), guests, people invited and co-hosts. By its code anyone in the organization with the link reads one; by its id, the people it names |
| `meet.session.create`, `meet.session.join`, `meet.session.list` | `meet_session_create`, `meet_session_join`, `meet_session_list` | Starts a meeting's call, asks to join it (in, waiting for a host, or refused, by the meeting's rules), and lists the times it was held, each a call of its own. Joining is not a step of flows |
| `meet.call.start` | `meet_call_start` | Rings members of the organization from Meet's Calls: one as a direct call, several as a group call |
| `meet.message.post`, `meet.message.list` | `meet_message_post`, `meet_message_list` | The chat of a call, for the people in it |
| `rtc.call.get`, `.list`, `.ringing` | `rtc_call_get`, `rtc_call_list`, `rtc_call_ringing` | A call one is in or was rung for, with who is in it and each invitation's state; one's calls; what rings now |
| `rtc.call.join`, `rtc.call.answer` | `rtc_call_join`, `rtc_call_answer` | Joins a call, or answers one that rings, on one device: the answer carries a join grant for the signaling connection, which only a program that sends media uses. Not steps of flows |
| `rtc.call.leave`, `.end`, `.invite`, `.update` | `rtc_call_leave` and the others | Leaves on one device or all; ends for everyone, as a host; rings more people; locks the call or lets only hosts publish a kind of media |
| `rtc.participant.admit`, `.remove`, `.restrict`, `.hand` | `rtc_participant_admit` and the others | A host lets someone in or not, removes them, or stops their microphone, camera or screen; anyone raises or lowers their hand. Nobody's microphone is turned on remotely |
| `rtc.deployment.check` | Where administration is opened | For the deployment's administrators: whether the media service answers, the address and ports it announces, and whether each STUN and TURN server answers |
| `recording.recording.start`, `.stop`, `.get`, `.list`, `.export`, `.share` | `recording_recording_start` and the others | A host starts and stops recording a call, where the organization lets people and a recorder is set up; the people in the call see its state; reading, exporting and sharing follow the recording's owner and grants alone |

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
pnpm cli skills get core                                            # how to work with this server, written for its version
pnpm cli logout                                                     # takes the access back on the server
```

`login --scope "read write administer"` asks for administration as well, which only an administrator can grant. The tokens are kept in `$XDG_CONFIG_HOME/open-workspace/cli.json` (`~/.config` without it), readable by its owner alone; an access token that ran out is renewed with the refresh token. A workspace of one's own has no accounts and needs no login: without one, the commands call its HTTP API as the local person. Output is JSON unless `--table` is given, and the exit code says the kind of refusal (`pnpm cli help` lists them), so a script can tell "not allowed" from "not found". A refusal is `code: message` and a `hint:` line on standard error, the capabilities it names as commands, or the error as JSON with `--json`. A command that changes something goes with an idempotency key of its own when `--key` gives none, and one that got no answer says its result is unknown and names the key to run it again with. `skills list` and `skills get <name>` read the server's skills, with the capabilities named as commands (AGT-13).

## How documents are changed

The office module ([modules/office/server/tools](../../modules/office/server/tools/index.ts)) makes a change in a Univer that runs without a page ([headless.ts](../../modules/office/server/tools/headless.ts)). It is the SDK's standard composition for Node, with the models and the Facade the editors use and the same formula engine, so the page opens the result as it is. Markdown becomes native headings, lists and tables through the SDK's own compiler. The module reaches the files through the `Documents` port in [platform/server-core/src/documents.ts](../../platform/server-core/src/documents.ts) and knows neither the database nor the files module.

Capabilities take named inputs: rows, a range, Markdown. The server does not run code a client sends; [decision 0002](../decisions/0002-document-tools.md) says why.

A capability that reads or changes a spreadsheet or a document works on the file's unit in the collaboration service, as the editors do ([modules/office/server/collaboration.ts](../../modules/office/server/collaboration.ts)). Its change is a changeset under the caller's name, which the service orders with everyone else's and checks like a person's: someone who may only view is refused. Whoever has the file open sees the change a moment later, and Drive's content follows. On a server without the collaboration service, one started without the `exchange` module, the capability saves a whole snapshot naming the revision it read, and makes its change again on what an editor saved in the meantime, up to three times.

## What is not there

- Changing what is in presentations, smart tables and whiteboards; they can be made and organized.
- Formatting, charts and filters in sheets. An export capability.
- Flows of several steps, with conditions and AI steps, kept as files (F1).
- Notifications that the tool list changed: they need sessions, which the endpoint does not keep.
- Approval policies for administration over MCP beyond the person's own rights (ADM-06's approvals).
