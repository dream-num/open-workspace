# 0002 How programs change documents: tools with named inputs, no client code on the server

Date: 2026-11-20. Status: accepted.

## Context

Every editor has to be usable by an AI assistant through MCP, including changing what is in a document. univer-workspace lets an agent write Univer's Facade JavaScript (`workbook.getActiveSheet().getRange("A1").setValue(…)`), runs it in isolated worker processes, and commits the result through the collaboration channel. That gives an agent the whole Facade, and [dream-num/skills](https://github.com/dream-num/skills) teaches agents to write such code. The requirements call changing documents by script UaC.

## Decision

1. **Changes are made on the server by a Univer without a page.** It is the SDK's standard composition, `@univer-cli/headless-univer`: the models and the Facade for sheets, documents, presentations, bases, boards and PDFs, with the Rust formula engine. These are the same models and the same Facade the editors use, so formulas are worked out and the page opens the saved snapshot as it is. The implementation is [server/modules/office](../../modules/office/server/tools/index.ts).
2. **A tool's input is named data, not code.** `sheet_write` takes rows and cells. `document_create` takes Markdown for a smart doc, which the SDK's `@univer-cli/doc-markdown-facade` compiles into native headings, lists and tables. The server does not run JavaScript a client sends.
3. **A save carries its revision.** Content is handed out with its revision, and a save says which revision it was made from. If the file was saved elsewhere in between, the save is refused (409) and nobody's change is overwritten silently. The rule is `planSave` in [shared/files.ts](../../platform/core/src/files.ts). An editor that is refused asks the person to reload; a tool that is refused makes its change again on what the editor saved, up to three times.

## Why not run the code

Running code a client sends lets any program that reaches MCP do anything on the server. The documentation of Univer's `@univer-cli/content-execution` says so itself: it does not judge whether code is safe and provides no process-level sandbox; isolation is the application's job. univer-workspace has separate executor processes, a worker pool and a handover of permissions for it. Our server is one process without such isolation, and Node's `vm` is not a security boundary. An assistant led astray by the content of a document must not thereby be able to read and write other things on the server.

Tools with named inputs can do less, but each one is explicit, validates its input and can be tested, and any MCP client can use them without first learning the Facade.

## Cost, and later

- Only sheets (read, write, reshape) and the two kinds of document (read, append, replace) are covered. Presentations, bases and boards can be made and not changed; charts, formatting and filters have no tools. They are added one at a time.
- Giving agents the whole Facade needs isolation first: a separate process, limited permissions, time and resource limits. "Run this code" then becomes one more tool, and the existing tools stay.
- A tool's change to a file that is open on a page does not appear in that editor until the file is opened again, and the editor's next save is refused with a request to reload. Live updates wait for the editors to use Univer's collaboration channel.
