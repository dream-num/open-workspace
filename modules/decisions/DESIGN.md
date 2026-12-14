# Decisions: technical design

Both Knowledge sources enumerate existing decisions with the repository's workspace and exclusive ID cursor. Ask for the page plus one ID. Discovery at API startup requests one item. The display list's limit and ordering do not constrain backfill. Bodies and option versions are read only when indexing the selected decision.

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`modules/decisions` follows the standard workspace split with zero cross-module imports:

- `server/repository.ts`: pure TypeScript repository contract (`DecisionsRepository`, `DECISIONS_REPOSITORY`), stored row interfaces, and an in-memory fallback for isolated unit tests.
- `server/service.ts`: business rules, access control, option versioning (`E.2`), live material-read verification and masking, recommendation adoption classification, human-confirmation enforcement for proposals and outside agents (`Z.3a`, `Z.14`), Part K attention notices, and event publication.
- `server/evidence-repository.ts`, `evidence-service.ts`, `evidence-capabilities.ts`, `evidence-routes.ts`, `knowledge-decision-anchor.ts` (`BP89`): append-only bitemporal evidence repository & service (`DECISION_EVIDENCE_PORT`), PROV-O lineage & `"same source"` independent confirmation counting, E.2 recommendation learning labels, fail-closed live source-rights redaction (with lineage anti-laundering), `decisions.evidence.*` capabilities & events, and canonical `decision` `PassageAnchor` producer/resolver.
- `server/extraction-intake.ts`, `extraction-capabilities.ts`, `extraction-routes.ts` (`BP92`): batched owner intake (`DECISION_EXTRACTION_INTAKE_PORT`, collapsing N inferred proposals into one Part K `decisions.extraction.batched` attention item per `(decisionId, ownerUserId, windowKey)`), `decisions.extraction.inbox` capability & REST routes enforcing live source-rights redaction and E.3 author-only review rules, and `decisions.extraction.batched` event emission.
- `server/index.ts`: `ServerModule` manifest (`resourceRoles`, `attentionKinds`, `events`, `knowledge` facts projection, `PASSAGE_SOURCES` registration, `DECISIONS_PORT`, `DECISION_SOURCE_PORT`, `DECISION_EVIDENCE_PORT`, and `DECISION_EXTRACTION_INTAKE_PORT` providers, and capabilities across HTTP, MCP, CLI, and Flows).
- `client/`: lazy-loaded GM3 Decisions app (`#/decisions`, `#/decisions/:id`, `#/decisions?new=1&...`, `#/decisions?decision=...&option=...&version=...`), `DecisionEvidencePanel.tsx`, `ExtractionProposalsBanner.tsx` (`BP92`, strictly hidden when `!useModelsConfigured()` or count === 0), `knowledge-navigation.ts`, `"My inferred positions"` view, semantic `--ow-*` tokens, paired EN + `zh-CN` catalogs, and model-free notices via `useModelsConfigured()`.
- `platform/database/src/schema/decisions.ts`, `decisions-evidence.ts`, `evidence-extraction.ts`, `sqlite/decisions.ts`, `postgres/decisions.ts`: paired SQLite and PostgreSQL migrations (`705`–`707`, `715`–`717`, `730`–`731`, `750`–`751`) and repositories.

## Contracts

All shared types, JSON Schemas, capability/event constants, and pure helpers live in `@open-workspace/core/decisions` (`platform/core/src/decisions.ts`) and `@open-workspace/server-core/decisions` (`platform/server-core/src/decisions.ts`), settled in `BP85`:

- **Ports provided:** `DECISIONS_PORT` (`decisions.service`), `DECISION_SOURCE_PORT` (`decisions.sources`), and `DECISION_EVIDENCE_PORT` (`decisions.evidence`), all looked up `on-use` by consuming modules (`approvals`, `copilot`, `minutes`, `automation`, and sibling Wave 2/3 modules) so modules stay decoupled.
- **Grant resource kinds:** `decisions.decision` and `decisions.proposal` (declared in `platform/core/src/grant.ts`, mapped to core roles `viewer`, `commenter`, `editor`, `manager` in `manifest.resourceRoles`).
- **Capabilities served (`BP73`, `BP89`, `BP92`):**
  - `decisions.decision.create`, `get`, `list`, `update`, `withdraw`, `reopen`
  - `decisions.option.add`, `update`, `remove`
  - `decisions.material.attach`, `detach`
  - `decisions.recommend`
  - `decisions.decide`
  - `decisions.action.link`
  - `decisions.proposal.list`, `confirm`, `decline`
  - `decisions.evidence.add`, `update`, `withdraw`, `list`, `confirm`, `explain`, `mine`, and `decisions.anchor.resolve` (`BP89`)
  - `decisions.extraction.inbox` (`BP92`)
- **Events published (`BP73`, `BP89`, `BP92`):** `decisions.decision.opened`, `changed`, `ready`, `decided`, `reopened`, `withdrawn`, `decisions.action.linked`, `decisions.evidence.added`, `confirmed`, `withdrawn`, `corrected`, and `decisions.extraction.batched`.
- **Attention kinds:** `decisions.waiting` (`P1`, `decision: true`, default action `decisions.decide`, elevating to `P0` when deadline/closing time is imminent) and `decisions.extraction.batched` (`P2`, `decision: true`, one batched card per decision owner per window).

## Data

Migrations `705`–`707` and `715`–`717` (strictly additive, paired SQLite & PostgreSQL, every table referencing `workspaces (id) ON DELETE CASCADE`):

- **`705` — `decisions`:** core decision state, question, optional `type_id`, lifecycle `state`, `source_path` + `source_json`, people (`owner_id`, `decider_ids_json`, `consulted_ids_json`, `informed_ids_json`), `deadline_at`, chosen option (`chosen_option_id`, `chosen_option_version`, `decided_by`, `decided_at`, `rationale`, `conditions_json`), `scope`, `reversibility`, `project_id`, `department_id`, `sensitivity_label_id`, `time_fields_json`, `context_completeness_json`, `reopened_count`, `recommendation_json`, `agent_decision_json`, `policies_applied_json`, `exceptions_json`, `assumptions_json`, `depends_on_ids_json`, `outcome_steps_json`, `fields_json`, `expected_outcome`, `created_by`, `created_at`, `updated_at`, `version`.
- **`706` — `decision_options`, `decision_option_versions`, `decision_materials`, `decision_actions`:**
  - `decision_options` + immutable `decision_option_versions` (`UNIQUE (workspace_id, option_id, version)`): adding an option creates version 1; updating summary, risks, cost, needs, or closing time appends version `current_version + 1` so recommendations and choices always bind to exact wording (`E.2`).
  - `decision_materials`: pinned `PassageAnchor`, `knownAt`, optional external record reference, and `source_path`.
  - `decision_actions`: linked task, flow run, approval, pending change, outside write, or execution plan with `driver`, `status`, and `graded_outcome` (`Y.3`).
- **`707` — `decision_source_links`, `decision_proposals`:**
  - `decision_source_links`: unique `(workspace_id, source_kind, source_type, source_id)` link from originating domain records (approvals, pending changes, minutes, chat threads, comments, flow steps, AIOps plans, AI releases) to a decision without duplicating source state (`Z.2`).
  - `decision_proposals`: proposed decisions from minutes, chat, comments, or Copilot model suggestions with status `pending` / `confirmed` / `declined`. Proposals never become `decided` until a human confirms them; declining marks the proposal `declined` and leaves zero decision record behind.
- **`715`–`717` (`BP89`) — `decision_evidence`, bitemporal/option-version indexes, `decision_recommendation_labels`:**
  - `decision_evidence`: append-only bitemporal evidence rows (`valid_from`, `valid_to`, `recorded_at`, `superseded_at`, `superseded_by_id`) storing pinned `anchor_json`, `quote_json`, `assertion` (`stated` / `inferred` / `confirmed` / `rejected`), `stance`, `(option_id, option_version)`, `conditions_json`, `scope`, `outcome_step_key`, `graded_outcome`, W3C PROV-O `provenance_json` (`wasGeneratedBy`, `wasDerivedFrom`, `confidence`, `basis`), and `metadata_json`. Corrections, confirmations, rejections, and withdrawals close the prior record interval and insert a new row linked via `superseded_by_id` / `wasDerivedFrom` without overwriting history.
  - `decision_recommendation_labels`: exact per-recommendation learning labels (`adopted`, `modified_then_adopted`, `not_adopted`) and preference pairs (`recommended_version -> chosen_version`) recorded when a decision is decided (`E.2`).

## How it works

### Authorization & Material Rights

- Every capability enforces authenticated workspace isolation, rejects guests and service accounts on member flows where appropriate, and checks live decision visibility: readers are the decision's owner, deciders, consulted, informed, creator, or workspace administrators when permitted.
- Attaching a workspace resource material (`drive.file`, `chat.message`, `chat.conversation`, etc.) checks live caller read permission via `AUTHORIZATION` (or source ownership) before pinning.
- On read (`decisions.decision.get`, `list`), attached workspace materials that the current viewer cannot read are masked (`"Restricted material"`, anchor and drift stripped) and surfaced as an `unreadable_material` gap in `contextCompleteness` so no inaccessible title, quote, or path leaks.

### Option Versioning & Adoption Labels (`E.2`)

- `decisions.option.add` creates an option at `currentVersion = 1` with version row `1`.
- `decisions.option.update` increments `currentVersion` and appends a new immutable `OptionVersion` whenever summary, risks, cost, needs, or `closesAt` changes.
- `decisions.recommend` binds `(optionId, optionVersion)` and tags AI-authored calls (`context.actor.agent` or `context.delegation`) with `byKind: "agent"` and `onBehalfOf`.
- `decisions.decide` records `(chosenOptionId, chosenOptionVersion)`, computes `adoptionLabel` on every recommendation via `classifyRecommendationAdoption` (`adopted` only when option and version both match; `modified_then_adopted` when option matches a later version; `not_adopted` otherwise), and blocks outside agents/delegated tokens from finalizing `decided` directly without human confirmation (`Z.3a`, `Z.14`).

### Three Accumulation Paths & Model-Free Operation (`Z.13`, `Z.14`, `P.3`)

- **Path 1 (`structured`) & Manual (`manual`):** Approvals (`modules/approvals`), Pending Changes (`modules/copilot/server/pending-changes.ts`), and Flow decision steps (`modules/automation`) call `DECISION_SOURCE_PORT` with `sourcePath: "structured"`. Manual `"New decision"` and `"Make this a decision"` (including from Chat messages/threads) create drafts with `sourcePath: "manual"`. All work with zero models configured.
- **Path 2 (`model`):** Meeting minutes decision items (`modules/minutes`) and Copilot decision-question runs (`modules/copilot/server/runs.ts`, when a model is configured) create `decision_proposals` with `sourcePath: "model"` and `requiresConfirmation: true`. Declining leaves zero decision recorded; confirming records the decision.
- **Path 3 (`outside_agent`):** Outside agents over MCP or CLI calling `decisions.decision.create` or `decisions.recommend` are automatically stamped with `source.path = "outside_agent"`, `agentId`, `onBehalfOf`, and AI-labelled recommendation attribution, while `decisions.decide` refuses finalizing `decided` until a signed-in person confirms.
- **No-model notice:** When `!useModelsConfigured()`, the Decisions page displays a plain non-error notice (`"Suggestions and briefs need a model, or your own agent connected over MCP"`) linking to `#/admin/p/models.ai` and MCP docs, with zero empty AI controls.

### Knowledge Graph Projection & `decision` Anchors (`Z.1`, `E.9`)

Decision briefs request one-hop entity expansion when checking for conflicting facts (SRC-014). The query uses the decision question and the reader's accessible material titles. Regenerating a brief for a recipient applies that person's current access at the original brief's `knownAt` cutoff.

`modules/decisions/server` declares `knowledge.facts` on `decisions.decision.decided` and registers `"decisions.decision"` in `PASSAGE_SOURCES` (`server/knowledge-decision-anchor.ts`) so every decided decision projects a bitemporal `Decision` entity (`validFrom` = `decidedAt` / `effectiveFrom`, `recordedAt` = event time) with `authorOf`, `decidedIn` (meeting, conversation, or document), and `partOf` (project) relations under live caller access checks. The passage source emits canonical `kind: "decision"` `PassageAnchor` values (`{ kind: "decision", decisionId, optionId?, version? }`) for the decision and every immutable `OptionVersion`, paired with deep-link navigation (`client/knowledge-navigation.ts`) that opens the decision, expands version history, and focuses the exact option version or evidence item.

### Bitemporal Evidence, Provenance & Redaction (`BP89`, `Z.17 E.1`–`E.4`, `E.11`, `E.14`, `E.16`)

- **Append-only bitemporal history:** Corrections, confirmations, rejections, and withdrawals close the previous row's `supersededAt` / `validTo` interval and append a new row linked via `supersededById` and `provenance.wasDerivedFrom`. Queries accept `asOf` (valid time) and `knownAt` (record time).
- **Anti-spoofing & author-only confirmation:** Model, extraction, or outside-agent callers are forced to `assertion: "inferred"` regardless of payload; `inferred` items never satisfy approval/decision requirements. Only the person whose position an `inferred` item represents may confirm or reject it (`decisions.evidence.confirm`), and `"My inferred positions"` (`decisions.evidence.mine`) is strictly scoped to `caller.userId` with zero cross-person lookup.
- **Lineage & independent counting:** Cycle-safe ancestor traversal resolves every restatement to its independent root origin(s), groups appearances under `"same source"`, and counts confirmations/positions strictly once per independent root origin.
- **Fail-closed live source-rights redaction:** Every read re-checks both decision read access and live read access to the cited source (plus any unreadable ancestor in a restatement's lineage chain). Unreadable sources return a redacted stub (`redacted: true`, anchor resource kind + `"A cited <kind> is restricted"`) stripping `quote`, `summary`, `conditions`, and sensitive metadata.

## Reading a page

The owner view applies the caller's id in the repository before pagination, using the existing workspace and owner index. The service still enforces visibility and the requested role. Only the returned page needs its options, versions, materials and actions. Each collection is read once for those decision ids and grouped by decision. Material and task access checks run for the viewer before returning any details. Overview requests skip these collections.

## Open

- `BP74`: full RACI/DACI decision rights evaluation in `modules/authorization` and per-type `agentDecision` (`with_review` / bounded `without_review`).
- `BP75`: model-drafted `decision-brief` skill, drafted rationale, and semantic precedent ranking.
- `BP76`, `BP83`, `BP84`, `BP91`: Admin decision types, post-decision reviews, time/watch triggers, policies in force, and `"Use as evidence"` app menus.
