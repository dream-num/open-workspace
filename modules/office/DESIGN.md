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

// For modules/sites, built (S2) as capabilities of the catalog instead of an interface of its own, so that the
// pipeline asks who is calling and any program can use them: server/tools/range.tools.ts.
//   office.range.list   { id }                                   -> worksheets, named ranges and tables, by id
//   office.range.read   { id, sheet, name | table }              -> { state: "found", headers, rows } | { state: "missing", missing }
//   office.range.append { id, sheet, name | table, record, stamp } -> the record as written and its row
//   office.range.try    { id, sheet, name | table, record, stamp } -> { state: "tried", headers, rows, row, record }, kept nowhere (S3)
//   office.range.name   { id, sheet?, range, name? }             -> the ids of the worksheet and the new named range
//   office.range.remove { id, name }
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
- What binds to a sheet names a named range or a table by its id and the worksheet by its id (`server/tools/ranges.ts`): the spreadsheet moves both with rows and columns inserted or deleted, and the ids stay through a rename, where a cell address would drift. The Facade names a defined name by its name alone, so its id is read from the workbook's own record of them, the `SHEET_DEFINED_NAME_PLUGIN` resource of a save. A record is added after the last row, as text and values and never as a formula, and the named range or the table grows to hold it in the same changeset; what stands right under it moves down. A column the record leaves empty whose last record holds a formula takes that formula, moved down a row, as a table's calculated column does: the formula is the sheet's own, never what the record sent (S3). `office.range.try` does the same in a workbook opened to read and let go of unsaved, so trying values needs read access alone and reaches nobody.
- An Office file is an import or an export of a stated version, never a second writable source. Each conversion is a task of the `exchange` queue; the SDK's Exchange Service converts it as the person who asked when its turn comes.

## Interface

Follows Google Docs, Sheets and Slides entry by entry, measured; what the SDK cannot do is disabled with the reason. See `docs/ui/editor.md` and `docs/ui/menus/`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- A trusted event of the SDK reaches everyone in a room but its origin, so the service cannot tell one editor alone to close; someone put out is evicted, and the page closes the document from its own check. A way to address one member would let Univer show its own message.
- The PDF UI takes the file’s edit capability in its editor configuration. A file without print permission opens without the SDK’s PDF print plugin.

## T1 acceptance scenarios

The document tools use the current user's file permissions and the existing collaboration session. HTTP, MCP, the CLI and flows share the capability definitions (DOC-01, DOC-02, DOC-05 and AGF-001 to AGF-003).

1. Add, read and update slides through a tool. A person opens the presentation and sees the same slide text. An update to an open presentation reaches the editor, and the content survives reopening it.
2. Create a smart table, add records with named fields and update a record by its stable id. A reader can list the schema and records. The editor shows the same values after reopening.
3. Add, read, edit and remove whiteboard items. A person opening the board sees the items retained by the tool. A viewer can read the board and receives a refusal when attempting to edit.
4. Export a supported document to a file in Drive. The generated file has the selected format, is downloadable, and appears in the permitted destination. A denied export or destination leaves no new file. An export never changes source content.
5. List the capabilities through MCP, call them through the normal server and check that successful changes identify the file and operation in events. Run the service and browser scenarios against SQLite and PostgreSQL.

The export capability returns a workspace task. Its worker uses the existing exchange queue and the SDK file service, then publishes the generated file and the Office export event in one Drive transaction. A retried task can recover the file reference from this event.

Collaboration has a separate database. Before a program submits a changeset, the service records its SDK session id and starting revision in a durable event-delivery task. If the workspace outbox is unavailable after the SDK commits, a worker finds the exact confirmed changeset and publishes the Office event under its original id. On deployments without collaboration, the event joins the Drive save transaction.

## T5 acceptance scenarios

1. Start the workspace with no cover service on SQLite and PostgreSQL. Create or open an Office file and return to Drive. The file-kind icon remains visible. Settings explains that the optional service is off. The workspace and its editors stay ready.
2. Configure `WORKSPACE_COVERS_URL` for the optional browser service. A cover requested after saving and leaving a file returns a PNG. Base covers retain their crop rectangle. An unreachable service leaves the file icon visible and a later request succeeds after the service returns.
3. Submit a conversion and a document tool that needs headless Univer. The client receives a task handle, sees its progression and can cancel queued work. Restart the worker and check that the task runs under its original actor and current file permissions, and that a retry produces one change. Exercise the SQLite and PostgreSQL queues.
4. Build the main image before and after separating the renderer with the same editor selection and base image. Record both image sizes in bytes. Verify that the new main image starts without a browser or a Playwright runtime and that the optional image can draw a real cover.

The renderer serves `GET health/ready` and `POST cover/{unit}` relative to its configured base URL. Readiness returns JSON with `ready: true` (HTTP 200), or `ready: false` and reason `page` or `browser` (HTTP 503). Rendering accepts the saved snapshot as JSON for the five units listed in `coverUnits`. It returns `image/png` with an optional `X-Cover-Crop` header containing left, top, width and height in pixels. HTTP 422 indicates an undrawable snapshot. HTTP 503 indicates a temporary renderer failure. The workspace checks the caller's ordinary permission before sending a render request.
