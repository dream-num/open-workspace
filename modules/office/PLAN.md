# Office: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## T1: More tools (done)

The presentation, smart table and whiteboard capabilities read and change the current collaborative document. The export capability creates a downloadable file through Drive’s document port. Drive rechecks source and destination permissions before publishing it.

A program can read a saved slide title through `office.slide.read` using the native `slideId` and `titleRevision`. To apply reviewed wording, `office.slide.change` accepts that ID as `slide` and the same number as `expectedRevision`. Concurrent edits invalidate the proposal. These operations preserve the title element’s position, the body, notes and other slides. For a selected text box, including a styled title, the read accepts the native slide and element IDs and an `expectedRevision`. It returns paragraphs of style spans. A reviewed `set_text` takes those paragraphs at the same revision and preserves the box, text styles, paragraph formatting and layout.

Outbox failure and recovery are exercised in `apps/api/src/office-tool-recovery.test.ts` against SQLite and PostgreSQL.

The [acceptance and handoff](T1-acceptance.md) maps each design scenario to its service or editor test and describes the integration points for translation and minutes.

Can run beside: Anything.

## T5: Optional covers and queued Office work

The [cover service](../../services/covers/README.md) owns the browser and render page. The workspace keeps its authenticated HTTP and MCP routes and uses the configured provider. The Docker Compose profile is off by default. The worker runs permission-checked conversions and document tools on separate queues. A caller can submit an Office tool, track or cancel the task and retrieve its private result through their original grant. The [acceptance record](T5-acceptance.md) lists the local and hosted checks.

## W5c: Editors follow capabilities (done, with W8)

Needs: W5a.

1. Provide `IAuthzIoService`; disable copy, print, export, comment by capability
2. Refuse download, export and duplicate on the server

Proves: AT-05.

Can run beside: W5b.

## W8: Collaboration (done)

Needs: W5.

1. Editors connect to the collaboration service instead of saving snapshots
2. Document tools write as participants
3. Snapshots record their log position; restore after a restart

Proves: AT-08, AT-09.

## W12: Worktrees off by default (done)

Needs: W6.

The Office server registers `features.worktree.enabled` with a default of `false`. While an organization leaves it off, no worktree tool is found and the server refuses whatever asks for one with `not_enabled`. AP5 made the switch one an administrator turns on.

The API tests cover discovery, the refusals, the setting's version across two instances and a queued branch operation on SQLite and PostgreSQL. Browser and CLI checks exercise the normal entry points.

Proves: AT-10, AT-47.

## AP5: Agent changes need review (in progress)

Needs: AP2.

1. Contracts in `platform/core/src/office-review.ts`; the port `DOCUMENT_REVIEW` in `platform/server-core` (done)
2. A document's setting and the record of its worktrees, kept on both databases (migrations 255 and 256) (done)
3. The organization's switch "Offer worktrees" unlocked; `office.review.get` and `office.review.update`, for whoever manages the document and never an agent (done)
4. An agent's change held from the main document: in the collaboration service for every way in, in Drive's own saves, and for a task queued before the setting was turned off (done)
5. The worktree's steps, `office.worktree.list`, `get`, `open`, `preview`, `submit`, `review`, `merge` and `discard`, with their events and audit rows; the document tools write a held change to the author's worktree (done)
6. File › Agent changes: the switch, disabled with the reason, the document's worktrees, Open in the editor (done; not compared with a Google product, which has no such setting)
7. The SDK's Worktree service, its stores on both databases, its endpoint beside the collaboration endpoint with the workspace's checks, the editors' Worktree client loaded with `import()`, merge and its evaluation (done)
8. `write_worktree` and `merge_worktree` asked of apps, through the pipeline's `acts` hook (done)
9. The review of a submitted worktree: the SDK's merge preview in a read-only editor beside what merging changes, Merge and Ask for changes from there; `office.worktree.preview` with `content` for programs (done)
10. The page a browser agent works in with its app's token, which `office.worktree.open` answers as `page` (done)
11. File › Agent changes disabled with the reason where the organization does not offer worktrees, and offered on a phone (done)
12. A Copilot run through the review: its edit in its agent's worktree, submitted by it, merged by the person (done)
13. The merge's result, in the review and from `office.worktree.preview` with `content` and the SDK's merge-preview route, only for those who may review or merge the worktree and for the agent that wrote it (the owner, 2026-11-28); `canPreview` on each worktree, and Review changes disabled with the reason for other readers (done)
14. A worktree's content, on its snapshot routes, in its room and through the capabilities, only for those who may edit the document, its reviewers and the agent that wrote it (the owner, 2026-11-28); `canRead` on each worktree, and Open disabled with the reason for other readers (done)

Proves: AGP-AT-04 in `apps/api/src/agent-review.test.ts` for each of sheet, doc, smartdoc, slide, base and board, through HTTP and MCP on SQLite and PostgreSQL, and with Copilot in `apps/api/src/agent-review-copilot.test.ts`; `tests/agent-review.spec.ts` at 1440×900 and 390×844.

## MW2: Mobile Office plugins

A PDF opens in the SDK’s page overview on a phone. Tapping a page opens its editor; the preview button returns to the overview. The app registers the read-only viewer where the file cannot be edited and the print plugin where printing is permitted. Sheets opens its version history in the SDK's mobile part, paired in `client/phone.sheet.ts` with the desktop plugin it replaces because its name differs; the collaboration client's plugins go through the phone swap in every editor, so a history without a mobile part (Docs, Slides, Smart tables, Whiteboards) is left out. The remaining phone features and their upstream package exports are tracked in [#64](https://github.com/dream-num/open-workspace/issues/64).

1. PDF page overview, editing and printing on a phone (done: `tests/mobile.spec.ts`)
2. Sheets' version history on a phone (done: `client/phone.test.ts`, `tests/mobile.spec.ts`)
3. Notes, pivot charts, slicers, references, the table of contents, structured fields, Smart tables' comments, ink, LaTeX on a whiteboard and the other products' version history: on the Univer release that brings their mobile parts. The 12 feature packages also lack a mobile export in [Univer 1.6.2](https://github.com/dream-num/open-workspace/issues/64#issuecomment-7239349560). The editor's More actions and desktop Help explain the limits for its file kind. `client/phone.test.ts` fails on the upgrade that brings one.

## G6: Office and exchange in every locale (in progress)

Needs: G2, G4, G5.

1. Contracts in `platform/core/src/office-locale.ts` (done)
2. A document's own locale, kept on both databases (migration 176), read and changed as capabilities with an event (done)
3. CSV and TSV import with a preview, its questions and its choices kept (done)
4. The export context, fixed on the first run of the export task (done)
5. Univer's `region` and `direction` from the context, the content language on the editor, File › Settings (done; the dialog is not yet compared with Google's)
6. The calculation time zone and clock, the calculation locale, right-to-left content and PDF on the server: on the Univer release that brings them ([DESIGN.md](DESIGN.md#open))

Proves: GAT-19 to GAT-22 in `apps/api/src/office-locale.test.ts` (HTTP and MCP, SQLite and PostgreSQL), `server/locale/csv.test.ts`, `server/locale/date-systems.test.ts`, `platform/database/src/office.test.ts` and `tests/office-locale.spec.ts`.

## N4: Collaboration on several machines (in progress)

Needs: N3, N5, W8.

1. The SDK's pub/sub and session tickets on the bus (`server/cluster.ts`), and `Bus.once` in `platform/server-core` for the tickets (done)
2. Without a license for several nodes: the endpoint without the pub/sub, `exchange.collaboration.get`, Admin › Apps › Office import and export and the start notes (done)
3. Sessions named by unit; the bus's 503 for a new session while it is down; sessions ended on stop (done)
4. The Admin upload and SDK preflight, host precedence, encrypted pair and per-machine reports are implemented. The owner can qualify the live broadcast with an issued multi-node license and the commands in the installation guide.

Proves: CL-01 and CL-06 in `apps/api/src/collaboration-nodes.test.ts`, `server/cluster.test.ts`, `tests/collaboration-nodes.spec.ts`.

## First-day sample publication (FR3)

- [x] Prepare both native files outside Drive's transaction. At publication, check the original channel, the caller's current right to read setup and create files, and the exact rows that the sheet will contain (SET-023).

- [x] Refresh only the enrolled native cells after a setup event or reopening. Exercise concurrent sharing and source loss in real Drive saves on both adapters and in native SQLite collaboration. The installed Chrome case verifies that dismissing a step changes the painted cells in the already-open sheet.
- [x] Recheck native PostgreSQL authorization and revision in one transaction. An [open editor](../../tests/setup-live-checklist.spec.ts) sees the update. A [disconnect test](../../platform/database/src/postgres/checklist-commit.test.ts) verifies the two possible outcomes of a lost commit reply.

## BP19: Generated presentations, documents and spoken documents (done)

Needs: T1, AP5; the models module's A1, A2, A6 and V5. Requirements GEN-001 to GEN-015 and acceptance GEN-AT-01 to GEN-AT-12 in [requirements-business-plus.md](../../docs/requirements-business-plus.md#generated-presentations-documents-and-spoken-documents). Each step is a pull request.

1. A presentation from instructions: `office.presentation.outline` and `office.presentation.generate`, the use `office.draft` in the feature `office.generation`, sources read as the caller, the plan in Slides' panel. Done: `server/generate/`, `modules/copilot/client/PresentationPlan.tsx`
2. Drafting and changing single slides, and rewording to bullets and below the original (GEN-003, GEN-004): `office.slide.draft`, `office.slide.place`, `bullets` and `placement` of `office.slide.change`, the slide form and the bullets suggestion in Slides' panel. Done: `server/generate/slide-draft.ts`, `server/tools/slides.ts`, `server/tools/slide-wording.ts`, `modules/copilot/client/SlideDraft.tsx`
3. A document from instructions and by a sample's style (GEN-005, GEN-006): `office.doc.draft`, `office.doc.place`, `server/generate/doc-draft.ts`, `modules/copilot/client/DocDraft.tsx`. Done
4. The spoken document and narration per slide (GEN-007, GEN-008): `office.doc.speak`, `office.doc.spoken.get`, `office.slide.narrate`, `office.speech` in `office.spoken`, `office_spoken_documents` (migration 347), `server/generate/spoken.ts`, `modules/copilot/client/SpokenDoc.tsx`, `modules/copilot/client/SlideNarration.tsx`. Done
5. Illustrations in slides and images in documents, on the models module's kind `image` (GEN-009): `office.slide.illustrate`, `office.doc.illustrate`, `office.slide.image.place`, `office.doc.image.place`, the `office.illustration` use in `office.illustrations`, embedded asset storage with Drive read guards (parts of the document's file since OD2), and `modules/copilot/client/IllustrationDraft.tsx`. Done
6. Google's allowances as settings (GEN-013, GEN-014): `models.allowance.docStyleImitation` (30/month), `models.allowance.imageGeneration` (30/month), `models.allowance.presentationGeneration` (20/day), `models.allowances.get`, Admin › Apps › AI models › Policies, wired into `office.doc.draft` (with `sample`), `office.presentation.generate` and `ModelService.draw`. Done

| Id | Scenario | Requirements | Held by |
| --- | --- | --- | --- |
| GEN-AT-02 | An outline of five steps from instructions and a document the caller may read; a file she may not read refuses the request and no model is called | GEN-001, GEN-012 | `apps/api/src/office-presentation.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `server/generate/presentation.test.ts`, `tests/presentation-plan.spec.ts` |
| GEN-AT-03 | A step renamed and one removed, then approved: the remaining slides in order, each with speaker notes, as one revision | GEN-002, GEN-011 | The same three |
| GEN-AT-12 | An agent's generated slides go to its worktree where agent changes need review | GEN-011 | `apps/api/src/office-presentation.test.ts` on both databases over HTTP and MCP |
| GEN-AT-04 | One slide drafted new and as a change of the selected one, shown, and placed on a click at the saved revision; a later edit, a reader and a protected deck refused with no model call | GEN-003, GEN-011, GEN-012 | `apps/api/src/office-slide-drafts.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `server/generate/slide-draft.test.ts`, `tests/slide-draft.spec.ts` |
| GEN-AT-05 | A text box's paragraphs become bullets, and a second version goes below the original, which keeps its words | GEN-004 | The same API test and `tests/slide-draft.spec.ts` |
| GEN-AT-06 | A document drafted from instructions and a source is shown as headings and paragraphs before anything changes, and inserted on a click as one change at the saved revision; stale revisions, readers, protected docs and agent-review holds are enforced | GEN-005, GEN-011, GEN-012, GEN-014, GEN-015 | `apps/api/src/office-doc-drafts.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `server/generate/doc-draft.test.ts`, `tests/doc-draft.spec.ts` |
| GEN-AT-07 | With a sample document, the proposal keeps the sample's headings in exact order and leaves the sample unchanged; unreadable or protected samples are refused with no model call | GEN-006, GEN-012 | The same API test, unit test and `tests/doc-draft.spec.ts` |
| GEN-AT-08 | Ada asks for the spoken version of a document with three sections; a queued worker task creates an audio file beside the document that plays in the page, and after an edit the page marks the audio out of date; unreadable, empty, over-limit and protected docs are refused with no model call | GEN-007, GEN-012, GEN-014, GEN-015 | `apps/api/src/office-spoken.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `server/generate/spoken.test.ts`, `tests/spoken-docs.spec.ts` |
| GEN-AT-09 | A deck where one of three slides has no notes returns three scripts (the missing one written from its slide) and audio for each; unreadable and protected decks are refused with no model call | GEN-008, GEN-012, GEN-014, GEN-015 | The same API test, unit test and `tests/spoken-docs.spec.ts` |
| GEN-AT-10 | Ada describes a picture in Slides and in Docs, sees the preview before anything changes, and inserts it on her click at the saved revision; permissions, protected files, MIME/magic-byte validation and agent-review holds are enforced | GEN-009, GEN-010, GEN-011, GEN-012, GEN-014 | `apps/api/src/office-illustrations.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `server/generate/illustration.test.ts`, `tests/bp19-illustrations.spec.ts` |
| GEN-AT-11 | With an allowance of one, the second request of the month is refused with the allowance's name, its number and the day it starts again, in the page and over HTTP and MCP | GEN-013, GEN-014 | `apps/api/src/bp19-allowances.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `modules/models/server/allowances.test.ts`, `tests/bp19-allowances.spec.ts` |

## OD2, step 3: Pictures as parts of the file (in progress)

Needs: OD1 (Drive's parts), W8. [Decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 4, and the owner's decision of 2026-12-11 on [#1287](https://github.com/dream-num/open-workspace/issues/1287): parts go only with their file, and Office answers which parts are in use for step 4. The design is [Pictures as parts](DESIGN.md#pictures-as-parts-of-the-file-od2-step-3). One pull request ([#1326](https://github.com/dream-num/open-workspace/pull/1326)).

1. The documents port's `partEntry` and `adoptPart`, and Drive's registry `PARTS_IN_USE` (`platform/server-core`, `modules/drive`). Done
2. The SDK's file service answered from parts for every picture and attachment of a unit; the editors name the document in the address they sign; the export names it; a tool's picture a part named by its hash; an import into a unit the SDK makes refused (`server/embedded-parts.ts`, `exchange.ts`, `client/collaboration.ts`). Done
3. An imported document's inline pictures made parts as its unit is made (`server/pictures.ts`, `collaboration.ts`). Done
4. Pictures the SDK kept before parts moved onto parts at each start where the worker runs (`server/pictures-move.ts`). Done
5. Which parts a document's content, open worktrees and Drive's kept drafts use, for Drive (`exchange.ts`). Done
6. After the review: a document made from a template or translated owns its pictures; Drive's kept drafts in the parts in use; `forDraft` only for a worktree's change; a full storage told as such; a finished move remembered. Done

| Id | Scenario | Held by |
| --- | --- | --- |
| OD2-AT-11 | A picture inserted through the editors' upload, into a document and a sheet, is a part of the file named by the SDK's id; it is read, with the document named, by its owner and a viewer, and refused to someone without access and without the document named; a viewer adds none; one larger than the largest part is refused with 413 and leaves nothing; a tool's picture is a part named by its hash, which the content names | `apps/api/src/office-pictures.test.ts` on SQLite and PostgreSQL, over HTTP and MCP |
| OD2-AT-12 | A copy made in Drive owns the pictures as its own parts, under the same names, read under the copy's access and not the original's, and opens | The same |
| OD2-AT-13 | The original and the copy exported to Word carry the picture | The same |
| OD2-AT-14 | An imported Word file's picture is a part of the new document once its unit is made, the content names it, it is read and exported; the conversion's files are the SDK's, not parts, and the file it read is gone after the conversion; an import into a unit the SDK would make is refused | The same; the sweep of conversion files in `server/embedded-parts.test.ts` |
| OD2-AT-15 | Pictures the SDK kept before render and export before the move, with or without the document named; the server's next start moves them onto parts of their files under the same names, without rewriting the content; they render and export after, under the document's access; the SDK's record stays | `apps/api/src/office-pictures.test.ts` on both databases; a run again in `server/embedded-parts.test.ts` |
| OD2-AT-16 | Office answers which parts a presentation's content, its open worktrees and the drafts Drive keeps of it use: a picture only an open worktree names is in use until the worktree is discarded, and one only a kept draft names is in use while the draft is kept; the answer says when its reading began; a document never opened is read from Drive; another organization's file and a folder have no answer | `apps/api/src/office-pictures.test.ts` on both databases |
| OD2-AT-18 | A document made from an organization template owns the pictures its source had as parts once opened, also after the source went to Trash, and they are refused to someone without access | `apps/api/src/office-pictures.test.ts` on SQLite and PostgreSQL |
| OD2-AT-19 | A translated copy owns copies of its source's parts and shows the picture under its own access | The same |
| OD2-AT-17 | In the page: a picture inserted in a Doc and a Sheet is a part of the file and renders after a reload; a copy made in Drive renders it; a viewer sees it; someone without access cannot read it by its address | `tests/office-pictures.spec.ts` in Chrome, on the server with accounts |

## PP1: Protected parts in the one authorization service (built, in review)

Needs: W5, W8, the authorization service's parts (modules/authorization, PP1). [Decision 0095](../../docs/decisions/0095-protected-parts-in-the-authorization-service.md) and the owner's decisions of 2026-12-11 on issue #1294 and of 2026-12-12, recorded there.

- [x] Answer every route of the SDK's authorization client from the service (`server/parts.ts`, `server/exchange.ts`): create, update, list, roles, collaborators and their changes, `allowed` and `batch_allowed` per object; under `/authz/view` only reading.
- [x] Check every change against the parts it touches, from every way in, in one commit middleware (`server/parts-guard.ts`, `parts-content.ts`, `parts-structure.ts`); after it, settle which parts the content holds.
- [x] Content new to a file, a copy's, an import's or a browser-only document's, brings parts of its own before its unit is made.
- [x] Programs: `office.part.list`, `.protect`, `.update`, `.unprotect`, `.grant`, `.revoke`, `.explain`, `.request`, on HTTP, MCP, the command line and flows; requests for access to a part reach its maker and the file's owner or a shared drive's managers.
- [x] The owner's decisions of 2026-12-12: a part is its maker's while they may edit the file; a move to another owner or shared drive takes the parts along and is no copy; requests tell the maker and the file's owner; a copy's parts are whoever's made it.
- [x] Copies: Drive's copy paths ask the service which parts a caller does not pass.
- [x] Every editor's object permissions turned on in the page (`objectPermissionTypes`).
- [x] The people picker for whom a part names in every editor's panel, and File › Protected parts.
- [x] Two real accounts in the page: in Sheets and in Docs one edits and the other is refused until named; in Slides, Bases and Boards each gets their own answer about a protected part. Refused edits in those three are tested on the server, not by hand in the page.

Proves: `apps/api/src/protected-parts.test.ts`, `protected-parts-changes.test.ts`, `protected-parts-ways.test.ts` and `protected-parts-makers.test.ts` on SQLite and PostgreSQL; `server/parts-structure.test.ts`; `tests/protected-parts.spec.ts` in Chrome.

## Every step

The committed Office event scenarios exercise direct SDK and MCP writes, sheet regions after an OT merge, draft isolation, document/slide/chart changes, and replay after an outbox outage on SQLite and PostgreSQL. [Commit projection tests](server/commit-events.test.ts), [SDK and MCP scenarios](../../apps/api/src/agent-review.test.ts), [recovery tests](../../apps/api/src/office-tool-recovery.test.ts).

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

The native document tools accept a reviewed summary as one paragraph. Refresh locates the same paragraph after reopening. A writer's edits or a missing anchor stop the refresh. The Office HTTP/MCP scenario checks that the body and its anchor share one revision on both databases.
