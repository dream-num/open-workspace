# Office

The editors built on Univer, the headless Univer on the server, collaboration, and import and export.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | N1 (shared storage for Office files and sheet blocks), N4 (collaboration on several machines), T1, T5, W5, W8, W12, G6, EN1 (drafts on a conflict), EN2 (protected sheets without offline editing, proofs on the collaboration connection), in the [roadmap](../../docs/roadmap.md) |
| Requirements | DOC-01 to DOC-06, DRV-06, WT-01 to WT-04, GLB-006, GLB-035 to GLB-043 |
| Read first | [Architecture, section 10](../../docs/architecture.md#10-documents-and-collaboration), [Editors in the default client](../../docs/ui/editor.md), [Decision 0002](../../docs/decisions/0002-document-tools.md) |
| Depends on | `platform/*`, `modules/drive`, `modules/authorization` |
| Today | `modules/office/client/` (seven editors), `modules/office/server/exchange.ts`, `modules/office/server/collaboration.ts`, `modules/office/server/conversions.ts`, `modules/office/server/tools/`, `modules/office/server/covers/`. On a workspace server every editor works on the file's unit in the Univer Server SDK's collaboration service (`client/collaboration.ts`), with version history, comments and the person's role through the SDK's permission points; tools change sheets, documents, presentations, smart tables and whiteboards as participants through a headless Univer; the worker runs conversions on `exchange` and headless tools on `office-headless`. The workspace forwards cover snapshots to the optional [cover service](../../services/covers/README.md). Saved files without an available image show their product icon. A page without a server saves whole snapshots. On a phone every editor registers Univer's mobile interface (`client/phone.ts`, one list per product), the collaboration client's plugins included: Sheets opens its version history in the SDK's mobile part. The Office server registers the disabled document-branch setting and refuses branch writes. `office.range.*` (`server/tools/ranges.ts`, `range.tools.ts`) reads and grows a sheet's named ranges and tables by ids that stay through edits, which is how a Site bound to a sheet reaches it (S2); a record added there takes the formulas its last record computes, and `office.range.try` works one out without keeping it, for a Site's visitor trying values (S3). A document's own locale (G6) is kept in `office_document_locales` (`server/locale/`): content language, calculation locale and time zone fixed from the owner's settings, read with the workbook's date system by `office.document.locale.get` and changed by `office.document.locale.update`; File › Settings shows it, and every editor gives Univer the format region as `region` and the interface's direction as `direction`. `office.sheet.import.preview` and `office.sheet.import` read CSV and TSV with each choice explained and ambiguities asked; `office.export.get` reads the context each export kept in `office_exports`. On several machines (N4, `server/cluster.ts`) the collaboration endpoint takes the Univer SDK's pub/sub and session tickets on the workspace's bus when the bus is shared; with a Univer license for one node the SDK refuses the pub/sub and the endpoint runs with the shared tickets alone, which Admin › Apps › Office import and export (`client/AdminCollaboration.tsx`, `exchange.collaboration.get`) and the start notes say. The editors name their unit in the session's ticket and WebSocket, new sessions are refused with the bus's retryable 503 while it is down, and a stopping process ends its sessions first. A conflict the SDK cannot resolve while the person's edits wait (EN1) is told to the editor shell, which keeps them as the person's draft in Drive and offers compare, keep theirs and keep mine as a copy; the SDK's own reload notice is off. The version history, the comments and the presence of a document name a service account's change by its name, marked as an app (K6, `server/people.ts`). |

## Office storage

With shared storage configured, the SDK writes uploaded files and conversion results below `univer/files/` in the deployment's S3 prefix. The SDK verifies the user's access before downloads and streams the bytes through its file endpoint. A local file record still contains its original bare file ID. Shared storage checks for the migrated object first and can read the original `<data>/files/<fileID>` on its original machine until copied. Keep the same bucket and prefix across restarts and finish copying the earlier files before retiring the original data directory.

On a new PostgreSQL installation with S3, the SDK stores worksheet blocks below `univer/blocks/` and persists their ledger and the rest of the document in SQL. Existing PostgreSQL document schemas keep their blocks in SQL and report this in startup notes. SQLite keeps worksheet blocks in its collaboration database. Preserve that database when moving the installation.

## Owns

- The seven editors and their menus
- Document tools on the headless Univer
- The collaboration service and the one write path
- Covers, import and export, including permission-checked document exports into Drive

## Offers to others

Document tools declare their acts on the Drive file. Queued submission declares the widest tool permission, editing a Drive file. Retrieving the result reads a workspace task. Page rendering and spreadsheet import previews act on supplied Office input, and export metadata is read from the export record (AGP-024, AGP-025).

- `office.*` capabilities; among them `office.range.list`, `read`, `append`, `try`, `name` and `remove`, the binding provider for sheets that `modules/sites` uses, run through the catalog's pipeline as the visitor; a context provider for Copilot

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | Editors, import and export, covers, tools for sheets and documents | done |
| T1 | Presentation, smart table and whiteboard content tools; export into Drive | done ([acceptance and handoff](T1-acceptance.md), [#157](https://github.com/dream-num/open-workspace/pull/157)) |
| MW2 | PDF page overview, editing tools and printing on a phone; Sheets' version history on a phone | in progress. The features left out on a phone ([design/clients.md](../../docs/design/clients.md#1-form-factors-in-the-page)) have no mobile part in Univer 1.6.0 or 1.6.1; `client/phone.test.ts` names the one an upgrade brings ([#64](https://github.com/dream-num/open-workspace/issues/64)). |
| T5 | Queued conversion and document tools, standalone worker recovery and optional covers | done ([acceptance](T5-acceptance.md)) |
| W5c | Editors follow the file's capabilities through the SDK's permission points (AT-05) | done, with W8 |
| W8 | Editors and tools write through collaboration; restore after restart (AT-08, AT-09) | done |
| EN2 | Protected documents ([decision 0044](../../docs/decisions/0044-protected-files-in-approved-browsers.md), ENT-025): opened without offline editing and with the collaboration client's local cache off and cleared, in an editor instance of their own; the unit route and the SDK's routes answered `private, no-store`; the collaboration service and the document tools ask the protection, so a revoked browser is put out at the next two-second check | in progress: `client/collaboration.ts`, `server/collaboration.ts`; EAT-03's check through the collaboration's permission route in `apps/api/src/protected-files.test.ts`; EAT-09 in `tests/protected-files.spec.ts`, written and not run |
| EN1 | Drafts kept on a conflict (ENT-001, ENT-002): the collaboration client tells the shell of the SDK's conflict with the local edits the server had not taken (`client/collaboration.ts`, the SDK's own notice off), and a draft is compared with the file cell by cell or paragraph by paragraph (`client/compare.ts`) | in progress: `client/compare.test.ts`; EAT-09 in `tests/drafts.spec.ts`, on an ordinary sheet and on the Finance sheet in a browser an administrator approved (its WebAuthn answered by `tests/support/authenticator.ts`), written and not run |
| N4 | Collaboration on several machines: the SDK's pub/sub and session tickets on the bus, sessions named by unit, refusal while the bus is down, sessions ended on stop, Admin's word on the license (CL-01, CL-06) | in progress on `wp/n4-collab-nodes`: `server/cluster.ts`, `apps/api/src/collaboration-nodes.test.ts`, `tests/collaboration-nodes.spec.ts` (written, not run). Commits heard across machines as they happen wait for a Univer license for several nodes ([DESIGN.md](DESIGN.md#open)) |
| K6 | A service account named in the version history and beside comments by its name, marked as an app (AGT-25) | done: `server/people.test.ts`, `apps/api/src/service-accounts.test.ts` on SQLite and PostgreSQL, `tests/service-accounts.spec.ts` |
| W12 | Worktree stays off (AT-10, AT-47) | done ([#154](https://github.com/dream-num/open-workspace/pull/154)). Verified across the browser, HTTP, CLI, MCP and queued tasks on both databases. |
| S2 | With `modules/sites`: the tools for what keeps its place in a sheet, named ranges and tables by id, read as headers and records and grown by one record | done: `server/tools/ranges.test.ts`, `apps/api/src/sites-bindings.test.ts` |
| S3 | With `modules/sites`: a record added takes the formulas the last record computes; `office.range.try` works one out unsaved, with read access | done: `server/tools/ranges.test.ts`, `apps/api/src/sites-live.test.ts` |
| G6 | Document locale settings (content language, calculation locale and time zone, date system); Univer's `locale`, `region` and `direction` from the context; CSV import with a preview; the export context (GAT-19 to GAT-22); the calculation time zone and right-to-left content on the Univer release that brings them | in progress (`wp/g6-office-in-every-locale`): settings, CSV import with a preview, the export context and File › Settings built; GAT-19 to GAT-22 in `apps/api/src/office-locale.test.ts`, `server/locale/*.test.ts` and `tests/office-locale.spec.ts`. Waiting on Univer: the calculation time zone, function names by the calculation locale, right-to-left content, PDF from sheets and documents on the server ([DESIGN.md](DESIGN.md#open)) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The Univer SDK appears only here, at one exact public version
- Univer's own interface is left as it is
- A menu entry is Available, Disabled with the reason, or Absent, by `docs/ui/README.md`
- The server runs no code a client sends
