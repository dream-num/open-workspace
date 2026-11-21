# What programs can do: capabilities over MCP and HTTP

How an AI assistant, an MCP client or any other program uses the workspace today. Each thing a program can do is a capability, described once and served over MCP and over HTTP from the same definition and the same implementation. Authorization for programs, the CLI and automation come later; the target is in sections 7 and 15 of [architecture.md](../architecture.md).

## The endpoint

`POST /workspace-api/mcp`, served by [protocols/mcp/src/mcp.ts](../../protocols/mcp/src/mcp.ts) with the official `@modelcontextprotocol/sdk`.

- Streamable HTTP without sessions: each POST carries one request and is answered with JSON. It works the same behind a proxy or with several servers.
- It accepts only requests addressed to this machine (it checks `Host`), so a page elsewhere cannot reach it through the browser.
- A caller sees the tools its scopes allow and that can run now, and no others. A tool that cannot do what was asked answers with the reason as its result; the request itself does not fail.
- With accounts turned on it answers 401: programs cannot say whom they act for yet (see [accounts.md](accounts.md)).

In an MCP client, give the address `http://127.0.0.1:3010/workspace-api/mcp`.

## Over HTTP

`GET /workspace-api/capabilities` answers with the catalog the caller may use: each capability's definition, its schemas, the channels it is served over and whether it can run now, with the reason when it cannot. `POST /workspace-api/capabilities/<id>` runs one; the body is its input and the answer its output as JSON, or a picture. A refusal comes with a status and `{ "code", "message" }`: 400 `invalid_input`, 401 `unauthenticated`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 503 `not_configured` or `unavailable`. The routes are in the OpenAPI document at `/workspace-api/openapi.json`, served by [protocols/http/src/http.ts](../../protocols/http/src/http.ts).

## The capabilities

Modules contribute them when they start ([platform/server-core/src/capabilities.ts](../../platform/server-core/src/capabilities.ts)), and the server keeps one catalog. Ids come from `drive.file.list`; the others take them.

| Capability | MCP tool | Does |
| --- | --- | --- |
| `workspace.status.get` | `workspace_status_get` | Says which modules run and what each can do right now |
| `workspace.module.list` | `workspace_module_list` | Lists the modules the server has, whether this deployment loaded each, and the services each needs and provides |
| `office.page.render` | `office_page_render` | Draws the first page of a Univer snapshot as a PNG. Offered where covers can be drawn |
| `drive.file.list` | `drive_file_list` | Lists files and folders, without Trash |
| `drive.file.read` | `drive_file_read` | Reads one file: an editor's file as its Univer snapshot, an uploaded text file as text |
| `drive.folder.create` | `drive_folder_create` | Makes a folder or a project |
| `drive.file.update` | `drive_file_update` | Renames, moves or stars; changes only what is given |
| `drive.file.trash`, `drive.file.restore` | `drive_file_trash`, `drive_file_restore` | Moves to Trash with everything inside; brings back |
| `drive.file.copy` | `drive_file_copy` | Copies a file with its content |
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

A program works in the organization its caller works in, and sees and changes only that organization's files ([decision 0020](../decisions/0020-organizations.md)). Administering an organization (its members, invitations, domains, groups and settings) is offered over HTTP to Admin and not to MCP clients (ADM-06).

The tools had shorter names before W2 (`files_list`, `sheet_write`); a client configured with those needs the new ones.

Capabilities that change something need the `write` scope. Drive's capabilities go by the catalog's rules in [platform/core/src/files.ts](../../platform/core/src/files.ts), the same ones the page's routes use: a project stays at the top, a folder cannot be moved into itself, the destination must exist. Deleting for good is not a tool; that stays with people.

## How documents are changed

The office module ([modules/office/server/tools](../../modules/office/server/tools/index.ts)) makes a change in a Univer that runs without a page ([headless.ts](../../modules/office/server/tools/headless.ts)). It is the SDK's standard composition for Node, with the models and the Facade the editors use and the same formula engine, so the page opens the result as it is. Markdown becomes native headings, lists and tables through the SDK's own compiler. The module reaches the files through the `Documents` port in [platform/server-core/src/documents.ts](../../platform/server-core/src/documents.ts) and knows neither the database nor the files module.

Capabilities take named inputs: rows, a range, Markdown. The server does not run code a client sends; [decision 0002](../decisions/0002-document-tools.md) says why.

A capability's save names the revision it read, like an editor's. If an editor saved in the moment between, the capability makes its change again on what the editor saved, up to three times. A file that is open in an editor does not show such a change until it is opened again, and that editor's next save is refused with a message to reload, so it cannot put the old content back.

## What is not there

- Changing what is in presentations, smart tables and whiteboards; they can be made and organized.
- Formatting, charts and filters in sheets. An export capability.
- Authorization for programs, delegation, long-running tasks, paging of the tool list and notifications when it changes, a CLI. These are requirements MCP-03 to MCP-06 and AG-02 to AG-04, work package W9 in the [roadmap](../roadmap.md).
