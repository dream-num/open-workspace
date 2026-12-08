# 0089 Decision evidence: one anchor format, locations aligned to Web Annotation, provenance aligned to PROV-O, stances as stated evidence

Date: 2026-12-08. Status: accepted (BP71, Supplementary Requirement Z.17 `E.1`–`E.16`). Extends [decision 0031](0031-knowledge.md), [decision 0077](0077-learning-data-never-evaluates-individuals.md), [decision 0081](0081-bitemporal-knowledge-access.md), and [decision 0084](0084-phase-1-boundary.md).

## Context

On `ef5468da`, Open Workspace already indexes and navigates passages through `PassageAnchor` (`platform/core/src/knowledge.ts`, 13 kinds), indexes Univer Office comments outside private worktrees, cites transcript time spans in meeting minutes, and exports BP54 TRL JSONL datasets with Croissant JSON-LD metadata. At the same time, roughly ten separate citation and provenance shapes exist across `platform/core` (`PendingChangeProvenance`, `PlaceMemoryProvenance`, `OutsideConnectionCitation`, `ResearchCitation`, `CallSourceCitation`, `NotebookCitation`, `PdfCitation`, `PassageEvidence`, `AttentionEvidence`, `IncidentEvidenceItem`), and neither W3C Web Annotation nor W3C PROV-O is used.

Without structured decision evidence, a manager's comment on a quote sheet ("85% is fine, this order only, with a full year paid in advance") cannot record which option version it answers, whether it is stated by the author or inferred by a model, whether minutes repeating it represent the same origin or a second confirmation, whether it is a one-off exception or standing policy, or how far the outcome progressed afterwards.

## Decision

1. **One internal location format: `PassageAnchor`, completed to 19 kinds with quotes (`E.8`, `E.9`).**
   - `PassageAnchor` remains the workspace's single internal location format because it fits the Univer editors and workspace apps directly and keeps navigation exact.
   - Six kinds join the existing thirteen (`file`, `paragraph`, `cell`, `range`, `chart`, `comment`, `baseRecord`, `boardElement`, `page`, `source`, `slide`, `message`, `minutes`):
     - `mailPart` (mailbox, message, MIME part, start offset);
     - `transcriptSegment` (call, transcript revision, segment, start/end ms, independent of minutes);
     - `calendarEvent` (calendar, event, occurrence);
     - `task` (list, task);
     - `outsideRecord` (connection, record ID, field);
     - `decision` (decision, option, and version).
   - Text-bearing kinds (`paragraph`, `cell`, `comment`, `message`, `mailPart`, `transcriptSegment`, `minutes`) carry an optional **quote anchor**: the exact quoted text with up to 32 characters before and after.
   - **Deterministic four-step resolution** (always re-checking the caller's live current rights per [decision 0081](0081-bitemporal-knowledge-access.md)):
     1. pinned revision if still current;
     2. quote searched in the current revision (`"this passage moved"`);
     3. pinned revision opened read-only when retained under `BP21` (`"this passage has changed since"`);
     4. `"the source location is unavailable"` with the reason (deleted, no longer readable, version not retained).
   - **Three-piece check (`E.9`):** every `PassageAnchor` kind must have (a) a producer (`PassageSource`), (b) client navigation with a test proving a click lands on it, and (c) a pure mapping function in `platform/core` to W3C Web Annotation (`E.10`). `pnpm check` refuses any kind missing one of the three (allowing newly declared kinds with pending producers only while explicitly listed during rollout).
   - **Incremental citation unification (`E.12`):** decisions use only `EvidenceItem` + `PassageAnchor` from day one. The ten existing citation/evidence shapes migrate to wrap `PassageAnchor` and `E.11` provenance only when their owning module is next changed; a `pnpm check` inventory tracks the shrinking list of unmigrated shapes.

2. **Locations aligned to W3C Web Annotation Data Model (`E.10`, `E.13`).**
   - Pure mapping functions in `platform/core` align all 19 `PassageAnchor` kinds to W3C Web Annotation targets and selectors without replacing internal storage:
     - `paragraph` → `TextPositionSelector` (+ `TextQuoteSelector` when a quote exists);
     - `page` (PDF) → `FragmentSelector` conforming to RFC 8118 (`page=`);
     - `minutes`, `transcriptSegment` → `FragmentSelector` conforming to W3C Media Fragments (`t=start,end`);
     - `cell`, `range` → `FragmentSelector` borrowing RFC 7111 row/column/cell syntax (explicitly noting spreadsheets have no W3C selector);
     - `comment`, `message`, `mailPart`, `baseRecord`, `slide`, `boardElement`, `chart`, `calendarEvent`, `task`, `outsideRecord`, `decision` → specific resource carrying the item's own identifier (with a selector only for an offset inside the item);
     - `file`, `source` → the resource itself.

3. **Provenance aligned to W3C PROV-O without RDF storage (`E.11`).**
   - Evidence items and migrated provenance shapes name their fields after PROV-O semantics while remaining ordinary relational/JSON models (no RDF triple store):
     - `author` → `prov:wasAttributedTo`;
     - `generatedBy` → `prov:wasGeneratedBy` (author's act, extraction run with model use & release, or outside agent call);
     - `derivedFrom` → `prov:wasDerivedFrom`;
     - `recordedAt` → `prov:generatedAtTime`;
     - `confidence` and `assertion` → named workspace extensions.
   - JSON-LD semantic exchange combining Web Annotation, PROV-O, and `schema.org` (`AgreeAction`, `DisagreeAction`, `ChooseAction`) is built only when a concrete consumer (enterprise knowledge graph or data catalog) is named, honoring `Y.8`'s standards rule.

4. **Option versions, assertion levels, lineage, scope, and outcome ladder (`E.1`–`E.6`).**
   - **Option versions (`E.2`):** editing an option (80% → 85%) creates a new version linked to the proposing evidence. Positions, conditions, recommendations, and final decisions always target a specific option version. Learning compares an agent's recommended version against the decided version: same version = `"adopted"`; later version of the same option = `"modified, then adopted"` (a preference pair, never `"adopted"`); another option = `"not adopted"`.
   - **Stated, inferred, and confirmed (`E.3`):** only an author's own verbatim words or structured act (approval, one-click stance) is `stated`. Anything concluded by a model, agent, or rule — including stances read from free text, emoji reactions interpreted as stances, paraphrased conditions, and causal links — is `inferred`, showing its basis and confidence. Only the person concerned may confirm, correct, or reject an inferred item about their own position (rejected items remain stored with record time). Inferred items **never** count as a decider's decision, an approval step, a consulted requirement of decision rights (`Z.3`), or a training target (`E.13`).
   - **Lineage and independent origin counting (`E.4`):** restatements (minutes from transcript, mail quoting chat, summary from source) record `derivedFrom`. Confirmations and positions count by **independent origin**, grouping restatements under `"same source"`.
   - **Conditions and scope (`E.5`):** explicit conditions become structured fields (and `Z.15` watch conditions where watchable). Every decision and policy exception carries scope `this case only`, `until a date`, or `standing`; one-off exceptions are labelled `"one-off: this case only"` and never presented by the secretary as policy.
   - **Outcome ladder (`E.6`):** each decision type declares ordered outcome steps reached by confirmed source evidence items (`Y.3`, `Y.4`), with withdrawals/cancellations ending validity bitemporally without overwriting record-time history (`BP68`), and unconfirmed steps remaining `unknown`.

5. **Stances in one action as stated evidence, never votes (`E.15`).**
   - Offered **only on proposals** (chat messages, Office comments, minutes items linked to a decision or marked `"Propose for decision …"`, and supported outside chat platform buttons where the secretary is present); ordinary messages show nothing new.
   - Four actions: `agree`, `disagree`, `agree with conditions` (one-line condition), and `question` (asks the question). Each records a `stated` position on that proposal's option version; changing or withdrawing ends the prior item's validity bitemporally (`BP68`).
   - **Never a vote:** the UI explicitly states `"Stances inform the decision; [decider] decides"` and names the decider from decision rights (`Z.3`). Stance counts never decide anything and never satisfy decision rights.
   - **Emoji reactions stay reactions:** emoji reactions are never automatically recorded as stated stances (a model may propose one only as `inferred`).
   - **Privacy (`E.14`):** positions are readable only by those who may read both the source and the decision; no capability, page, or export ranks, scores, or lists a person's positions across decisions (extending [decision 0077](0077-learning-data-never-evaluates-individuals.md)). Only `consulted` people named by decision rights receive one attention item asking for their stance; no one else is nudged.

6. **No retroactive extraction over history in Phase 1 (`E.7`, `E.16`).**
   - Live evidence extraction (path 2 of `Z.14`) runs only on content created or changed after the feature is turned on for a place, proposing batched `inferred` items to the decision owner under existing indexing rights (`KG1`).
   - Content created while extraction was off is **not** retroactively mined in Phase 1 (the owner, 2026-12-08). People can still attach earlier items manually (`"Use as evidence"`) or via outside agents (inferred until confirmed).

## Alternatives

- **Store locations and provenance natively in RDF / W3C Web Annotation JSON-LD (refused).** Loses direct editor coordinate precision, adds triple-store complexity violating [decision 0001](0001-stack.md), and slows interactive navigation and SQLite/PostgreSQL queries. Pure alignment mappings give interoperability without a second internal model.
- **Treat emoji reactions or majority stances as decisions (refused).** Blurs casual reactions with deliberate positions, bypasses single-decider accountability and `Z.3` decision rights, and corrupts learning signals.
- **Run retroactive extraction over all historical chats, mails, and documents when a model is added (refused).** Creates uncontrolled cost, noisy unasked-for proposals over closed history, and unexpected privacy exposure.

## Consequences

- `docs/standards.md` records both `Aligned` (Web Annotation, PROV-O, `schema.org`, IBIS, OMG DMN) and `Exchanged` standards with the exact `E.10` and `E.11` mappings.
- `BP85` settles the shared `PassageAnchor` (19 kinds + quote), `EvidenceItem`, `OptionVersion`, `Stance`, `Assertion`, `OutcomeStep`, and client stance contribution point contracts in `platform/core` and `platform/client-core`.
- `BP86`–`BP92`, `BP75`, `BP77`, and `BP84` deliver anchor resolution, three-piece checks, mail/transcript/calendar/task anchors, evidence storage, one-click stances, `"Use as evidence"` menus, outcome ladders, scope/exception policy proposals, and forward-only evidence extraction.
