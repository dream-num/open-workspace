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
- Version history and comments are the SDK's history and comment services, in the same database, behind the same checks; names and pictures come from the organization. A change or a cursor of a service account (K6, decision 0056) is named by the account's name with an app's mark, "Invoices import (app)", from `SERVICE_ACCOUNTS` where the directory of members does not know the id (`server/people.ts`): Univer shows a user as a name and a picture only, so the mark is in the name, in the reader's interface language (English and Chinese so far).
- What binds to a sheet names a named range or a table by its id and the worksheet by its id (`server/tools/ranges.ts`): the spreadsheet moves both with rows and columns inserted or deleted, and the ids stay through a rename, where a cell address would drift. The Facade names a defined name by its name alone, so its id is read from the workbook's own record of them, the `SHEET_DEFINED_NAME_PLUGIN` resource of a save. A record is added after the last row, as text and values and never as a formula, and the named range or the table grows to hold it in the same changeset; what stands right under it moves down. A column the record leaves empty whose last record holds a formula takes that formula, moved down a row, as a table's calculated column does: the formula is the sheet's own, never what the record sent (S3). `office.range.try` does the same in a workbook opened to read and let go of unsaved, so trying values needs read access alone and reaches nobody.
- A conflict (EN1, ENT-001): when the collaboration client cannot follow the server (a remote revert, a changeset it cannot transform or that the server rejected) it clears its offline cache and reports the edits the server had not acknowledged on `CollaborationEntity.conflict$`. `client/collaboration.ts` tells the shell through `CollaborationState.conflicts`, whether such edits waited; the shell then keeps the editor's snapshot as the person's draft in Drive (`drive.draft.keep`) and asks what to keep, or, with nothing waiting, opens the document again from the server's copy. The SDK's default conflict notice (`enableDefaultConflictUI`) is off, since it only offers to reload. `client/compare.ts` compares a draft with the file from the two snapshots, cell by cell for a sheet and paragraph by paragraph for a document; the other products say only that the two differ.
- An Office file is an import or an export of a stated version, never a second writable source. Each conversion is a task of the `exchange` queue; the SDK's Exchange Service converts it as the person who asked when its turn comes.

## Several machines (N4)

[design/cluster.md, section 6](../../docs/design/cluster.md#6-collaboration-on-several-machines) places this; `server/cluster.ts` builds it.

- **Pub/sub and tickets on the bus.** The design names `RedisPubSubAdapter` and `RedisSessionTicketStore` of `@univerjs-pro/collaboration-cluster-redis` (1.6.0 exists on npm); the workspace does not install that package, and adds no dependency for it. Its two classes answer interfaces of `@univerjs-pro/collaboration-endpoint`, `IPubSubAdapter` (`publish`, `subscribe` answering a `Disposable`, `dispose`) and `ISessionTicketStore` (`issue(record, ttlMs)`, `consume(ticket)` once), which `busPubSub` and `busTickets` answer on `BUS`: the SDK's channels under `office.collab.`, sharded on a Valkey cluster as every channel of the bus; a ticket an opaque 256-bit string whose record is a value read once (`Bus.once`, SET with PX and GETDEL). A record's `customData`, the request's `ExecutionContext`, is stored as JSON, as the SDK's Redis store does, and the checks of `collaboration.ts` read it the same on every machine. A message published while the bus is down is lost, never an error: the clients recover changes from the revisions.
- **The license.** A Univer license for one node, the free tier and the development license that comes with the repository among them, makes the endpoint refuse `pubSub` at construction. The endpoint is then made with the shared tickets only (`mode: "refused"`); `exchange.collaboration.get` and Admin › Apps › Office import and export say so with the nodes the license allows (`ICollabLicense.nodesLimit`), and the start notes say to set a license for several nodes with `open-workspace license set`. With such a license, `endpoint.license.nodes.status` is shown when the machine is beyond its limit.
- **Sessions by unit.** The editors add `unitID` to their session-ticket and WebSocket addresses (the SDK's client keeps a query it is given and adds `sessionTicket`), so that the gateway hashes the session with the unit's other requests.
- **The bus down.** The ticket route and the upgrade are refused with the bus's 503, `Retry-After` and `retryable` (CL-06). Open sessions go on: their changes are committed in the database, which is the only truth.
- **Stopping.** A `preClose` hook destroys the process's collaboration WebSockets, so that the HTTP server does not wait on them and their editors reconnect elsewhere.

## A document's locale, imports and exports (G6)

[design/globalization.md, section 7](../../docs/design/globalization.md#7-office-data-and-exchange) places these; this is how Office builds them.

- **Settings** (`server/locale/settings.ts`). A row of `office_document_locales` per document: content language, calculation locale, calculation time zone, the version, whose context they were fixed from, and, for a document an import made, how its file was read. They are fixed the first time anyone reads them, from the owner's resolved context (the `LOCALIZATION` port), else the caller's, else the product's; two first readers at once keep the first row that arrives. Only `office.document.locale.update` changes them: edit access, `expectedVersion`, a new version and `office.document.locale.changed` in one transaction. No value, formula or format of the document is touched (GLB-006, GLB-037). A workbook's date system is not stored: it is the snapshot's `dateSystem`, as Univer keeps it and XLSX carries it, and nothing here changes it.
- **What Univer does not apply** is in `engine` with its reason, and the page shows it disabled: the calculation time zone (`NOW()` follows the zone of whoever calculates), the calculation locale for function names (the formula engine reads the instance's interface language) and right-to-left content. Changing the zone is refused as `unsupported`, so that nothing looks done that is not.
- **Editors.** Univer is created with the interface language as `locale`, the nearest Univer region to the person's format region as `region` (same language and script, the same region preferred), and the interface language's direction as `direction` (`client/locale.ts`). A collaborated editor sets the document's content language on its element as `lang`.
- **CSV and TSV** (`server/locale/csv.ts`). Decoding, splitting and typing are the workspace's own, because the SDK's CSV import infers types without saying why and has no decimal comma or date order. A choice is `given`, `detected` from the bytes, taken from the `region` or a `default`, each with a reason. A date or a number the file leaves ambiguous, and a currency symbol several currencies share, become questions with their readings, and `office.sheet.import` is refused until they are answered. A column has one type. The new workbook is made from values, never formulas, with a text format on text, `yyyy-mm-dd` on dates of the 1900 system, and the amount's symbol and decimals on amounts.
- **Exports** (`server/tools/export.tools.ts`). Before converting, the export task fixes its context in `office_exports` under its task and step: the document's revision, the asker's language, region and zone from the task's stored context, the document's settings and date system, the converter and its version, the fonts, who and when (the task's creation). A retry reads it back; if the document moved on and no file was made yet, the retry is refused rather than make a file its record does not describe. `office.export.get` finds the record from the file made.

## Interface

Follows Google Docs, Sheets and Slides entry by entry, measured; what the SDK cannot do is disabled with the reason. See `docs/ui/editor.md` and `docs/ui/menus/`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- A service account is marked as an app by a word in its name, since Univer's `IUser` has no field for the kind of author; a picture of its own, such as the symbol of an app, would need a drawn image the SDK shows as an avatar and is not made. The mark's text has English and Chinese; the other languages come with the step that finalizes them.
- **The calculation time zone and clock** (GLB-036, GAT-19). Univer 1.6.0, the release in use, still works out `NOW()` and `TODAY()` in the zone of the browser or the Node process, and takes no injected clock. The zone is kept per document from the start and handed over on the release that takes it (decision 0009).
- **The calculation locale.** The 1.6.0 formula engine reads the locale of the instance, the reader's interface language, for function names and regional text functions. Values and formulas are stored canonically, so no result differs by reader today, but the locale a workbook keeps is not applied until Univer reads it from the workbook.
- **Right-to-left content** (GLB-044). Univer 1.6.0 turns its interface with `direction: "rtl"` and lays content out left to right.
- **PDF of sheets, documents and slides on the server** (GAT-22). The server converter of 1.6.0 writes PDF only from PDF documents; the editors print to PDF in the browser. A multilingual PDF export with a fixed context and the deployment's fonts waits for a server PDF writer, and for the server's font provider (`WORKSPACE_FONTS_PROVIDER`, design/globalization.md section 8), which is not built: an export records `fonts.provider: "none"` until then.
- **CSV export by region.** `office.document.export` writes CSV as the converter does, comma-separated and with machine numbers. Whether a person's export should follow their region's delimiter and decimal separator, as Excel's does, or stay machine-readable, as Google Sheets' does, is not settled.
- **A revision fixed when an export is asked.** The capability pipeline has no step that runs when a task is queued, so the revision is fixed when the task first runs, which is right after it is asked unless the queue is full.
- **A document's content language from its content.** The knowledge index still takes a passage's language from the snapshot's `locale`; reading it from the document's settings is G10's or the knowledge module's.
- A trusted event of the SDK reaches everyone in a room but its origin, so the service cannot tell one editor alone to close; someone put out is evicted, and the page closes the document from its own check. A way to address one member would let Univer show its own message.
- The PDF UI takes the file’s edit capability in its editor configuration. A file without print permission opens without the SDK’s PDF print plugin.
- EN1, ENT-001: a draft is the editor's whole snapshot as it held it at the conflict, not the SDK's `localChanges` (its unacknowledged mutations), because the snapshot opens as a copy and compares as cells without the SDK. Replaying the mutations on the file as it is now would keep fewer of the other side's changes out of the way, but needs the SDK's transformation in the page and is not built. Slides, smart tables and whiteboards have no comparison yet: the dialog says only that the draft differs.
- EN2, ENT-025: whether one Univer instance can hold a protected document with offline editing and the local cache off beside others that keep them is not confirmed with the SDK. `enableOfflineEditing` is read when the collaboration client's plugin is registered; each editor here makes its own Univer, so a protected document opens in an instance of its own with `enableOfflineEditing: false`, `ILocalCacheService.disableLocalCache()` and `clearOfflineData` for its unit.

- **Collaboration across machines as it happens** (N4, CL-01). The development license is for one node, so the SDK's pub/sub is not run anywhere here: a change committed on one machine reaches the sessions of another when their client next fetches what it missed, not at once. `apps/api/src/collaboration-nodes.test.ts` checks the broadcast across machines when `UNIVER_LICENSE` and `UNIVER_LICENSE_KEY` hold a license for several nodes; the owner provides one for CI (decision 0017, item 7). Whether `api` and `worker` processes, which make an endpoint so that what their tools commit is published, should count as nodes of that license is to be asked of Univer.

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
