# MCP: what programs can do

How an AI assistant or any other MCP client uses the workspace today. The target, with one capability definition serving HTTP, MCP, the CLI and automation, and authorization for programs, is in sections 7 and 15 of [architecture.md](../architecture.md).

## The endpoint

`POST /workspace-api/mcp`, served by [protocols/mcp/src/mcp.ts](../../protocols/mcp/src/mcp.ts) with the official `@modelcontextprotocol/sdk`.

- Streamable HTTP without sessions: each POST carries one request and is answered with JSON. It works the same behind a proxy or with several servers.
- It accepts only requests addressed to this machine (it checks `Host`), so a page elsewhere cannot reach it through the browser.
- A caller sees the tools its scopes allow and no others. A tool that cannot do what was asked answers with the reason as its result; the request itself does not fail.
- With accounts turned on it answers 401: programs cannot say whom they act for yet (see [accounts.md](accounts.md)).

In an MCP client, give the address `http://127.0.0.1:3010/workspace-api/mcp`.

## The tools

Modules declare tools where they declare routes ([platform/server-core/src/module.ts](../../platform/server-core/src/module.ts), `Tool`), and the endpoint collects them. Ids come from `files_list`; the other tools take them.

| Tool | From | Does |
| --- | --- | --- |
| `workspace_status` | server entry | Says which modules run and what each can do right now |
| `render_first_page` | covers | Draws the first page of a Univer snapshot as a PNG |
| `files_list` | files | Lists files and folders, without Trash |
| `file_read` | files | Reads one file: an editor's file as its Univer snapshot, an uploaded text file as text |
| `folder_create` | files | Makes a folder or a project |
| `file_update` | files | Renames, moves or stars; changes only what is given |
| `file_trash`, `file_restore` | files | Moves to Trash with everything inside; brings back |
| `file_copy` | files | Copies a file with its content |
| `document_create` | office | Makes a spreadsheet, document, smart doc, presentation, smart table or whiteboard. A sheet can start with rows, a smart doc with Markdown, a document with paragraphs |
| `sheet_read` | office | Reads cells: a range, or everything a sheet holds. Returns values with formulas worked out, and the formulas by cell |
| `sheet_write` | office | Writes rows from one cell onwards. Text starting with `=` is a formula and is worked out before the answer. A sheet that is named and missing is added |
| `sheet_reshape` | office | Inserts or deletes rows and columns; adds, renames or deletes a sheet |
| `doc_read` | office | Reads a document's text, a paragraph per line, headings marked with `#` |
| `doc_write` | office | Adds paragraphs at the end, or replaces everything (Markdown for a smart doc) |

Tools that change something need the `write` scope. The tools that organize files go by the catalog's rules in [platform/core/src/files.ts](../../platform/core/src/files.ts), the same ones the page's routes use: a project stays at the top, a folder cannot be moved into itself, the destination must exist. Deleting for good is not a tool; that stays with people.

## How documents are changed

The office module ([modules/office/server/tools](../../modules/office/server/tools/index.ts)) makes a change in a Univer that runs without a page ([headless.ts](../../modules/office/server/tools/headless.ts)). It is the SDK's standard composition for Node, with the models and the Facade the editors use and the same formula engine, so the page opens the result as it is. Markdown becomes native headings, lists and tables through the SDK's own compiler. The module reaches the files through the `Documents` port in [platform/server-core/src/documents.ts](../../platform/server-core/src/documents.ts) and knows neither the database nor the files module.

Tools take named inputs: rows, a range, Markdown. The server does not run code a client sends; [decision 0002](../decisions/0002-document-tools.md) says why.

A tool's save names the revision it read, like an editor's. If an editor saved in the moment between, the tool makes its change again on what the editor saved, up to three times. A file that is open in an editor does not show a tool's change until it is opened again, and that editor's next save is refused with a message to reload, so it cannot put the old content back.

## What is not there

- Changing what is in presentations, smart tables and whiteboards; they can be made and organized.
- Formatting, charts and filters in sheets. An export tool.
- Authorization for programs, delegation, long-running tasks, paging of the tool list and notifications when it changes, a CLI. These are requirements MCP-03 to MCP-06 and AG-02 to AG-04, work package W9 in the [roadmap](../roadmap.md).
- Tool names by module namespace (`drive_file_list`), which comes with the capability registry in W2.
