# Decisions: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`modules/decisions` follows the standard workspace split with zero cross-module imports:

- `server/repository.ts`: pure TypeScript repository contract (`DecisionsRepository`, `DECISIONS_REPOSITORY`), stored row interfaces, and an in-memory fallback for isolated unit tests.
- `server/service.ts`: business rules, access control, option versioning (`E.2`), live material-read verification and masking, recommendation adoption classification, human-confirmation enforcement for proposals and outside agents (`Z.3a`, `Z.14`), Part K attention notices, and event publication.
- `server/index.ts`: `ServerModule` manifest (`resourceRoles`, `attentionKinds`, `events`, `knowledge` facts projection, `PASSAGE_SOURCES` registration, `DECISIONS_PORT` and `DECISION_SOURCE_PORT` providers, and capabilities across HTTP, MCP, CLI, and Flows).
- `client/`: lazy-loaded GM3 Decisions app (`#/decisions`, `#/decisions/:id`, `#/decisions?new=1&...`) using semantic `--ow-*` tokens, paired EN + `zh-CN` catalogs, and model-free notices via `useModelsConfigured()`.
- `platform/database/src/schema/decisions.ts`, `sqlite/decisions.ts`, `postgres/decisions.ts`: paired SQLite and PostgreSQL migrations (`705`–`707`) and repositories.

## Contracts

All shared types, JSON Schemas, capability/event constants, and pure helpers live in `@open-workspace/core/decisions` (`platform/core/src/decisions.ts`) and `@open-workspace/server-core/decisions` (`platform/server-core/src/decisions.ts`), settled in `BP85`:

- **Ports provided:** `DECISIONS_PORT` (`decisions.service`) and `DECISION_SOURCE_PORT` (`decisions.sources`), both looked up `on-use` by consuming modules (`approvals`, `copilot`, `minutes`, `automation`) so modules stay decoupled.
- **Grant resource kinds:** `decisions.decision` and `decisions.proposal` (declared in `platform/core/src/grant.ts`, mapped to core roles `viewer`, `commenter`, `editor`, `manager` in `manifest.resourceRoles`).
- **Capabilities served (`BP73`):**
  - `decisions.decision.create`, `get`, `list`, `update`, `withdraw`, `reopen`
  - `decisions.option.add`, `update`, `remove`
  - `decisions.material.attach`, `detach`
  - `decisions.recommend`
  - `decisions.decide`
  - `decisions.action.link`
  - `decisions.proposal.list`, `confirm`, `decline`
- **Events published (`BP73`):** `decisions.decision.opened`, `changed`, `ready`, `decided`, `reopened`, `withdrawn`, and `decisions.action.linked`.
- **Attention kind:** `decisions.waiting` (`P1`, `decision: true`, default action `decisions.decide`, elevating to `P0` when deadline/closing time is imminent).

## Data

Migrations `705`–`707` (strictly additive, paired SQLite & PostgreSQL, every table referencing `workspaces (id) ON DELETE CASCADE`):

- **`705` — `decisions`:** core decision state, question, optional `type_id`, lifecycle `state`, `source_path` + `source_json`, people (`owner_id`, `decider_ids_json`, `consulted_ids_json`, `informed_ids_json`), `deadline_at`, chosen option (`chosen_option_id`, `chosen_option_version`, `decided_by`, `decided_at`, `rationale`, `conditions_json`), `scope`, `reversibility`, `project_id`, `department_id`, `sensitivity_label_id`, `time_fields_json`, `context_completeness_json`, `reopened_count`, `recommendation_json`, `agent_decision_json`, `policies_applied_json`, `exceptions_json`, `assumptions_json`, `depends_on_ids_json`, `outcome_steps_json`, `fields_json`, `expected_outcome`, `created_by`, `created_at`, `updated_at`, `version`.
- **`706` — `decision_options`, `decision_option_versions`, `decision_materials`, `decision_actions`:**
  - `decision_options` + immutable `decision_option_versions` (`UNIQUE (workspace_id, option_id, version)`): adding an option creates version 1; updating summary, risks, cost, needs, or closing time appends version `current_version + 1` so recommendations and choices always bind to exact wording (`E.2`).
  - `decision_materials`: pinned `PassageAnchor`, `knownAt`, optional external record reference, and `source_path`.
  - `decision_actions`: linked task, flow run, approval, pending change, outside write, or execution plan with `driver`, `status`, and `graded_outcome` (`Y.3`).
- **`707` — `decision_source_links`, `decision_proposals`:**
  - `decision_source_links`: unique `(workspace_id, source_kind, source_type, source_id)` link from originating domain records (approvals, pending changes, minutes, chat threads, comments, flow steps, AIOps plans, AI releases) to a decision without duplicating source state (`Z.2`).
  - `decision_proposals`: proposed decisions from minutes, chat, comments, or Copilot model suggestions with status `pending` / `confirmed` / `declined`. Proposals never become `decided` until a human confirms them; declining marks the proposal `declined` and leaves zero decision record behind.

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

### Knowledge Graph Projection (`Z.1`)

`modules/decisions/server` declares `knowledge.facts` on `decisions.decision.decided` and registers `"decisions.decision"` in `PASSAGE_SOURCES` so every decided decision projects a bitemporal `Decision` entity (`validFrom` = `decidedAt` / `effectiveFrom`, `recordedAt` = event time) with `authorOf`, `decidedIn` (meeting, conversation, or document), and `partOf` (project) relations under live caller access checks.

## Open

- `BP74`: full RACI/DACI decision rights evaluation in `modules/authorization` and per-type `agentDecision` (`with_review` / bounded `without_review`).
- `BP75`: model-drafted `decision-brief` skill, drafted rationale, and semantic precedent ranking.
- `BP76`, `BP83`, `BP84`, `BP89`–`BP92`: Admin decision types, post-decision reviews, time/watch triggers, policies in force, and evidence/stance workflows.
