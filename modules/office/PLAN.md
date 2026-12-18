# Office: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## T1: More tools (done)

The presentation, smart table and whiteboard capabilities read and change the current collaborative document. The export capability creates a downloadable file through Drive’s document port. Drive rechecks source and destination permissions before publishing it.

A program can read a saved slide title through `office.slide.read` using the native `slideId` and `titleRevision`. To apply reviewed wording, `office.slide.change` accepts that ID as `slide` and the same number as `expectedRevision`. Concurrent edits invalidate the proposal. These operations preserve the title element’s position, the body, notes and other slides. For a selected text box, including a styled title, the read accepts the native slide and element IDs and an `expectedRevision`. It returns paragraphs of style spans. A reviewed `set_text` takes those paragraphs at the same revision and preserves the box, text styles, paragraph formatting and layout.

Outbox failure and recovery are exercised in `apps/api/src/office-tool-recovery.test.ts` against SQLite and PostgreSQL.

The [acceptance and handoff](T1-acceptance.md) maps each design scenario to its service or editor test and describes the integration points for translation and minutes.

Can run beside: Anything.

PDF export (G6) uses the optional render service for spreadsheets, documents, smart docs, slides and boards. The HTTP and MCP tests exercise the export task, and the renderer test reopens printed slides to check for visible content.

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

- [x] AGP-052 and AGP-AT-04. Inspect a submitted Copilot edit, exclude a change and confirm the remaining proposal in Compare. Cover cancellation, feedback, read-only history and narrow screens in [agent review](../../tests/agent-review.spec.ts) and [product coverage](../../tests/office-comparison.spec.ts).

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
6. The calculation time zone and clock, the calculation locale, right-to-left content: on the Univer release that brings them ([DESIGN.md](DESIGN.md#open))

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

## MN2: Mentions in the text (in progress)

Needs: PE1, W8, MN1. Decision [0094](../../docs/decisions/0094-mentions-held-then-told-and-in-the-editors.md), points 1, 2, 4, 6 and 8 (the `notice` and `discuss` stages); requirements PEO-003 to PEO-007 in [requirements-people-and-mentions.md](../../docs/requirements-people-and-mentions.md). Issue [#1291](https://github.com/dream-num/open-workspace/issues/1291).

1. The contract in `platform/core/src/office-mention.ts`: the field and its instruction, and the anchor of each mention (unit, segment, sheet or page, range id). Done
2. The server reads the `APP_MENTION` fields of each committed revision of a main document or workbook, compares them with the revision before and publishes `office.mention.created`, once per mention newly picked, and `office.mention.removed` through MN1's contract, with the revision as their order, for members the author may find; a field in a formula is refused where any change is submitted (`server/mentions.ts`, `server/commit-delivery.ts`, `server/collaboration.ts`). Done
3. Programs: `office.mention.list`; `office.doc.read` and `office.slide.read` with the names the directory has now; `office.sheet.read` with a rich-text cell's text and its mentions; `office.mention.create`, which writes a mention in a document, a cell or a shape and refuses a person who cannot read the document unless `withoutNotifying` is set (`server/tools/mention.tools.ts`, `server/tools/mention-place.ts`). Done
4. The page: @ in a document's body, headers and footers and in a cell opens the client core's people list in the SDK's popup, the pick is written with `ReplaceSelectionCommand`; MN1's notice, whose Undo also takes the field out; the SDK's people source answered from the directory; a formula holding a mention is not committed (`client/mentions.tsx`, `client/mention-text.ts`, `client/mention-io.ts`, `client/sheet.ts`). Done
5. The text of shapes in Slides, Docs and Sheets, read, listed, told and offered the panel (`client/mention-shapes.ts`, `server/mentions.ts`), and the formula bar as the place of input verified in the page. Done
6. The platform dialog lets the author share, mention quietly, or cancel before writing text or a comment. Programs give a role in `office.mention.create` with `share` ([DESIGN.md](DESIGN.md#mentions-in-the-text-mn2)). Built

| Id | Scenario | Held by |
| --- | --- | --- |
| MN2-1 | @ in a document's body opens the workspace's people panel; the pick is a `FIELD` with the person's id in its instruction, styled as a mention | `tests/office-mentions.spec.ts`, `client/mention-text.test.ts` |
| MN2-2 | @ in a cell does the same in the cell's text; in a cell that is a formula the panel stays closed; a field forced into a formula is refused from a session and from a program's tool | `tests/office-mentions.spec.ts`, `apps/api/src/office-mentions.test.ts` (both databases, HTTP and MCP), `server/mentions.test.ts` |
| MN2-3 | The author sees MN1's notice; Undo takes the mention out of the text and nobody is told | `tests/office-mentions.spec.ts` |
| MN2-4 | Left in place, the person's bell shows it after the organization's delay | `tests/office-mentions.spec.ts`, `apps/api/src/office-mentions.test.ts` |
| MN2-5 | A committed mention is told once; a later commit that keeps it tells nobody again; taking it out publishes its removal, and one taken out within the delay tells nobody | `apps/api/src/office-mentions.test.ts` |
| MN2-6 | A non-member, and a member who may not read the document, are not told | `apps/api/src/office-mentions.test.ts` |
| MN2-7 | Text that only looks like a mention, typed without picking, is none (PAT-06) | `tests/office-mentions.spec.ts` |
| MN2-8 | Programs read each mention with the person's id and current name over HTTP and MCP; a renamed person reads right (PAT-05) | `apps/api/src/office-mentions.test.ts` |
| MN2-9 | A mention survives reopening and is in a second person's editor | `tests/office-mentions.spec.ts` |
| MN2-10 | A mention taken out right after it was written tells nobody, whichever commit's delivery reaches the outbox first (20 slips, worker at its default interval) | `apps/api/src/office-mentions.test.ts`, `modules/notifications/server/mentions.test.ts` |
| MN2-11 | A person is told only of a mention newly picked for them: a paste within the document or from another, a removal put back, a copied document and a duplicated sheet tell nobody | `apps/api/src/office-mentions.test.ts`, `server/mentions.test.ts` |
| MN2-12 | The panel's keys (arrows, Escape, Tab), the editor's own Undo and Redo, and a second editor receiving the field as it is written | `tests/office-mentions.spec.ts` |
| MN2-13 | A cell whose draft became a formula while it holds a mention is not committed, with the reason | `tests/office-mentions.spec.ts` |
| MN2-14 | A mention taken out by someone who may not find its person in the directory tells nobody | `apps/api/src/office-mentions.test.ts` |
| MN2-15 | A mention newly picked, taken out and put back within the delay (cut and paste, Undo and Redo) is held again and told once; put back after telling, it tells nobody | `apps/api/src/office-mentions.test.ts`, `tests/office-mentions.spec.ts` |
| MN2-16 | A field without `pickedIn` is told like a person's when a program's change commits it, and tells nobody from an editor's session | `apps/api/src/office-mentions.test.ts` |
| MN2-17 | A removal is published whoever takes the mention out: one of a person hidden from the directory, deleted by a member who may not find them, tells nobody | `apps/api/src/office-mentions.test.ts` |
| MN2-18 | A mention taken out by one member and put back by another within the delay stays its author's, is held again and told once | `apps/api/src/office-mentions.test.ts`, `modules/notifications/server/mentions.test.ts` |
| MN2-19 | Restoring the version before a held mention takes it out and tells nobody | `apps/api/src/office-mentions.test.ts` |
| MN2-20 | @ in a placeholder and a table's cell on a slide and in a shape in Docs and Sheets mentions someone; programs read it with its shape; Undo takes it out of the shape, also while its text is open | `tests/office-mentions.spec.ts`, `server/mentions.test.ts` |
| MN2-21 | @ in the formula bar mentions someone in the cell; in a formula the panel stays closed | `tests/office-mentions.spec.ts` |
| MN2-22 | A program mentions a person in a document, a cell and a slide over HTTP and MCP; a person who cannot read the document is refused with `person_cannot_read` and nothing is written, unless `withoutNotifying` is set, and then nobody is told | `apps/api/src/office-mentions.test.ts` |
| MN2-23 | A mention is its author's who first wrote its id in the document's history, whoever moves, pastes, restores or completes it, and tells only as they wrote it. An id that was something else first, that the document began with, or that another person's mention has, tells nobody | `apps/api/src/office-mentions.test.ts`, `server/mentions.test.ts` |
| MN2-24 | A text inside a document's data is written whole: a change of some of its letters is refused | `apps/api/src/office-mentions.test.ts`, `server/mentions.test.ts` |

## MN3: Mentions in comments (in progress)

Needs: MN1, MN2. Decision [0094](../../docs/decisions/0094-mentions-held-then-told-and-in-the-editors.md), points 1, 5 and 6 (the `notice` and `discuss` stages); requirements PEO-003 to PEO-007 in [requirements-people-and-mentions.md](../../docs/requirements-people-and-mentions.md). Issue [#1292](https://github.com/dream-num/open-workspace/issues/1292).

1. Docs uses the native comment command. Programs submit the same range decoration with the root comment (`client/doc.plugins.ts`, `server/doc-comment-anchor.ts`).
2. The server reads the `MENTION` ranges of each comment as it is committed and publishes `office.mention.created` and `office.mention.removed` through MN1's contract, with an anchor per comment and person (`server/comment-mentions.ts`). Built
3. Programs: comments listed, started, answered, edited and deleted, with the people they mention; `office.mention.list` with the mentions in comments (`server/comments.ts`, `server/tools/comment.tools.ts`). Built
4. The page: the panel of MN2 on the SDK's default comment editor, the notice and its Undo (`client/comment-mention-field.ts`). Built

| Id | Scenario | Held by |
| --- | --- | --- |
| MN3-1 | @ in the draft of a new thread, of a reply and of an edited comment opens the workspace's people panel; the pick is the comment's own `MENTION` range, the person's id as its `rangeId` | `tests/office-comment-mentions.spec.ts`, `client/comment-mentions.test.ts` |
| MN3-2 | The panel's keys (arrows, Enter, Tab, Escape) are taken before the comment editor: nothing is sent, no line is broken and the draft stays; changing the search clears the previous candidates before another pick. Enter while an input method composes picks nobody, and Backspace takes a mention whole | `tests/office-comment-mentions.spec.ts` |
| MN3-3 | Nobody is told of a draft. Once the comment is sent the author sees MN1's notice, and the person is told once after the delay. Opening the notification locates the discussion by the mentioned comment’s id after checking access. Undo takes the mention out of the sent comment and nobody is told | `tests/office-comment-mentions.spec.ts`, `apps/api/src/office-comment-mentions.test.ts` |
| MN3-4 | An edit that keeps a mention tells nobody again, one that names someone new tells only them; a mention edited out, and a comment or a whole thread deleted, within the delay tells nobody | `apps/api/src/office-comment-mentions.test.ts` |
| MN3-5 | The server reads the comment's content: a person only in the list the SDK sends, "@Bob" typed, and a mention pasted from elsewhere tell nobody (PAT-06) | `apps/api/src/office-comment-mentions.test.ts`, `server/comment-mentions.test.ts` |
| MN3-6 | PAT-04 as the owner settled it on 2026-12-11: Bob, who cannot read the document, is not told of Ada's mention in a comment; telling Ada before sending is OD4's dialog for a person and `person_cannot_read` for a program | `apps/api/src/office-comment-mentions.test.ts` |
| MN3-7 | A mention in a comment survives reopening and reaches a second person's editor; someone who may only comment mentions people like anyone, in Docs and in Sheets | `tests/office-comment-mentions.spec.ts` |
| MN3-8 | A program lists, starts, answers, edits and deletes comments with mentions over HTTP and MCP, under the rights a person has; names are the directory's current ones (PAT-05) | `apps/api/src/office-comment-mentions.test.ts` |
| MN3-9 | A mention whose comment was committed when the server stopped is published once after it starts again | `server/comment-mentions.test.ts` |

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
| OD2-AT-27 | A template carries the picture that fills a shape, and a document made from it owns it as a part its fill names; an upload into a full storage is refused with 413 and Drive's words | The same |
| OD2-AT-19 | A translated copy owns copies of its source's parts and shows the picture under its own access | The same |
| OD2-AT-17 | In the page: a picture inserted in a Doc and a Sheet is a part of the file and renders after a reload; a copy made in Drive renders it; a viewer sees it; someone without access cannot read it by its address | `tests/office-pictures.spec.ts` in Chrome, on the server with accounts |

## OD2, step 4: Freeing a document's space (Office's share)

Needs: step 3. The step is Drive's ([plan and scenarios](../drive/PLAN.md#od2-step-4-freeing-a-files-space)); Office's share, with the follow-ups of step 3's second review:

- [x] The open worktrees read before and after the document; which of the parts that came lately the document has named (`exchange.ts`, `namedInHistory` in `server/pictures.ts`).
- [x] Every part whose name stands in the content as text is in use, such as the picture that fills a shape (`partNamesInText` in the core).
- [x] The picture that fills a shape, a media element's poster and a list's picture bullet carried into templates, and the fills of an import made parts (`server/pictures.ts`).
- [x] A freed picture drawn as removed in older versions (`server/removed-picture.ts`, `server/embedded-parts.ts`).
- [x] The list of organization templates without their content; the pictures of one template bounded at publishing (`office.template.maxPictureMegabytes`).
- [x] The move of stored pictures goes on from its last page at later starts (`server/pictures-move.ts`).

Proves: OD2-AT-20 to OD2-AT-26 in `apps/api/src/file-space.test.ts`; OD2-AT-18 in `apps/api/src/office-pictures.test.ts` for the template's bound and list, OD2-AT-27 for a shape's fill; the rules alone in `server/embedded-parts.test.ts`.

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
