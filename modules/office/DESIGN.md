# Office: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The editors are the client; the headless Univer, collaboration and conversion are the server.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface DocumentSession {                    // how an editor, a tool or a script works on a document
  facade: unknown;                             // Univer's Facade for the unit
  revision: string;
  commit(): Promise<string>;                   // through collaboration once W8 is there; a conditional save until then
}

interface BindingProvider {                    // for modules/sites
  query(context: ExecutionContext, binding: DataBinding): Promise<BoundData>;
  mutate(context: ExecutionContext, binding: DataBinding, change: BoundChange): Promise<void>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- The Univer Server SDK's own tables for collaboration and files, in the chosen database
- Snapshots are the content of files in Drive

## How it works

- One write path: a change is a Univer operation sent to the collaboration service, which orders, deduplicates and persists it before confirming. Tools and scripts join as participants through the headless Univer.
- A file's unit is made by the server from Drive's content when the file is first opened (`POST /workspace-api/files/:id/unit`), or from a template or a conversion the page hands it; nobody else may make one. After each committed change the module writes Drive's content and preview from the unit, as a trusted participant.
- The editors register the collaboration client with their own plugins, leave undo, permissions and mentions to it, and give pictures and a Base's attachments to its storage. They reach it through its services, not its Facade: the Facade's extension of `FUniver` would ask every later Univer for the client, and the page also makes short-lived editors without one, to convert an upload or fill a template. Typing in a document reaches the changes 300 ms later; a flush settles it first. A shared workbook opens on its first sheet.
- The collaboration client's `IAuthzIoService` asks the server's authorization routes, which answer every `UnitAction` with the workspace's action for that file and person, so the SDK's own menus follow the same answer. The service checks every read, join and change on the server, and people in an open document again every two seconds ([design/permissions.md](../../docs/design/permissions.md#7-where-it-is-enforced)).
- Version history and comments are the SDK's history and comment services, in the same database, behind the same checks; names and pictures come from the organization.
- An Office file is an import or an export of a stated version, never a second writable source. Each conversion is a task of the `exchange` queue; the SDK's Exchange Service converts it as the person who asked when its turn comes. The whiteboard's PowerPoint conversion, which the Exchange Service does not take, is a task of the same queue.
- The document tools (`server/tools/`) work on each product through its Facade in the headless Univer: sheets and documents, presentations by their layouts and placeholders (`slides.ts`), smart tables by field and option names with ISO dates (`bases.ts`), whiteboards with the board toolbar's sticky notes, shapes, text and connectors (`boards.ts`). `session.ts` opens a file, records the mutations a tool ran and submits them as one changeset, or saves conditionally without collaboration. A change is told as `office.document.changed`; `office.document.export` converts with the SDK's converter and keeps the result in Drive through the documents port's `upload`.
- Every call of a tool is a task of the `documents` queue, and the call waits for it (`tools/queue.ts`, [decision 0047](../../docs/decisions/0047-document-tools-wait-their-turn.md)): it gives its place up after `office.documents.waitSeconds` without a turn, and its answer is sealed for it (`sealed.ts`), since an organization's administrators see every task's output.
- Covers are drawn by the optional service `services/covers` (Univer's render page in a headless Chromium); `server/covers/` hands it each cover with the page's license and reports `service` as the reason covers are off when it is not set or does not answer.

## Interface

Follows Google Docs, Sheets and Slides entry by entry, measured; what the SDK cannot do is disabled with the reason. See `docs/ui/editor.md` and `docs/ui/menus/`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- A trusted event of the SDK reaches everyone in a room but its origin, so the service cannot tell one editor alone to close; someone put out is evicted, and the page closes the document from its own check. A way to address one member would let Univer show its own message.
- The PDF editor has no permission points in 1.5.2; there the shell's menus are the only place that follows the role.
- Taken for T1, reversible: the slide layouts a program names are Google Slides' (`title`, `title_and_body`, `title_only`, `section_header`, `two_columns`, `blank`); a new presentation's empty first slide is replaced by the first slide added; a smart table's read answers 100 records unless asked, as Airtable's list does, and at most 1,000; options a program names must exist (`add_options` adds them) rather than being made on the fly; sticky notes take the board toolbar's eight colors by name. Exports go beside the document when the caller may add there, at the top of their files otherwise, as a copy does.
- Taken for T5, reversible: one document task per process at a time (`office.documents.concurrency`), as the headless Univer ran one piece of work at a time before; reads wait in the queue like changes, so that what holds a whole document in memory is always counted; the event `office.document.changed` is published once collaboration confirmed the change, outside its transaction, so a crash between the two can lose it while Drive's `files.file.saved` still follows. `pnpm features` does not offer the covers service yet; compose's profile `covers` starts it.
