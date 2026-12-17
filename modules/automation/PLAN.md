# Automation: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## Contextual reviews

`server/draft.test.ts` checks catalog ranking, typed bindings, effect checks, permission fallback, model input isolation, the subject and reason of a reminder, declared states, ambiguous mappings and entity-specific conditions. `server/durable.test.ts` covers external events before activation and revocation between admission and dispatch, plus expired risks after a wait. Both database engines verify a saved mapping and reject edited filters and disabled connections. `apps/api/src/knowledge-business-context.test.ts` verifies that the template disappears when proactive help is off and an explicitly enabled review stops creating tasks once work is complete.

F2 (FLW-010, FAT-02) also checks local schedules, structured references, event fields, branch visibility and the difference between personal and named graph reads in `server/draft.test.ts`. `tests/flows-ai.spec.ts` checks a correction in both languages, the retained input and the absence of a saved flow.

The same drafting tests cover nested references, result-only requests, in-person approvals and read-only historical queries with one or both time coordinates (BP68 U.1–U.4). The bilingual browser test covers invalid dates before saving. The existing Knowledge acceptance suite checks corrections and current access on both database engines.

## W7: One automation

Needs: W7 of `platform/server-core`.

1. A starter from an event and one action step, both from the registry, run in the worker. Done: `server/engine.ts`, tested in `apps/api/src/server.test.ts` and `tests/work.spec.ts`

Proves: AT-33, AT-34.

## F1: Flows as files

Needs: W5, W7, W14.

1. The document types and the capability and event schemas in `contracts/`. File revisions, the document runner, capability checks and the new tables on both databases are implemented. The verifier checks the pinned DSL 1.0.0 schema. Migration 71 preserves W7 flows and pending deliveries on SQLite and PostgreSQL.
2. The editor draws the stored definition, inserts steps at a chosen position and builds each form from the function schema.
3. My flows, Activity, the panel and Admin use the same server operations as HTTP and MCP. The Capability library and editor share app, type and keyword filters for events and steps. Add a step ranks ready choices by the starter and in-scope outputs. Browser acceptance scenarios in `tests/flows.spec.ts` and `tests/flows-ai.spec.ts` cover local suggestions and availability with model features enabled or disabled. The optional goal field uses the drafting model only on submit. The server and picker both reject unavailable results. The HTTP and MCP scenarios in `apps/api/src/flows-ai.test.ts` check availability, validation and the absence of saved flows and runs.
4. The [knowledge search scenario](../../apps/api/src/knowledge-flow-search.test.ts) publishes a catalogued `knowledge.search:1@default` step and runs it as an organization service account on both databases. The source file's sharing controls the citation returned on each run.

## X6: Outside connections

Needs: X1, F1.

1. The contracts in `contracts/connections.ts`: a connection as it is shown, an approval, the capabilities, the two steps and the events. Done.
2. Connections, approvals and callback waits kept on both databases (migrations 74 and 75), with the repository's contract tests. Done.
3. Steps the engine runs itself in `server/runner.ts`: a step answers its output or what it waits for, and a waiting run is woken once. Done.
4. `server/connections.ts`, `outside.ts` and `kinds.ts`: the administrative capabilities, the calls with their proofs under the address rules of deliveries, the kinds of data read from a step's expressions, approvals, and the callback route. Done: `server/*.test.ts`, `apps/api/src/connections.test.ts`.
5. Admin › Apps › Connections for flows, the connection and operation chosen by name in the step's panel, and what a run waits for in Activity and on its page. Done: `tests/connections.spec.ts`.

Proves: AGT-10, AGT-11.

## F2: Words and AI

Needs: F1.

1. The contracts in `contracts/ai.ts`: the AI steps with the shape each declares, the plan a model drafts a flow as, the templates. Done
2. AI steps with a declared output, asked of the models module by the uses the manifest declares, their answers checked before a later step reads them. Done: `server/ai.ts`, `server/ai.test.ts`
3. A model drafts a plan from the capabilities the person may use in flows; the server builds the definition, checks it and answers a proposal; the person saves it and turns it on. The templates are plans built the same way. Done: `server/draft.ts`, `server/draft.test.ts`
4. Discover's box to describe a flow and its templates, the AI steps in the picker by name, a Decide step's answer in a run. Done; the browser test `tests/flows-ai.spec.ts` is written
5. Copilot offers active manual flows under @ (FLW-002, FAT-09). The skill editor links those same flows by active revision. Both use the normal `automation.flow.list`, `automation.flow.get` and `automation.flow.run` tools.

Proves: FAT-02, FAT-07, FAT-09, FAT-13, FAT-15 in `apps/api/src/flows-ai.test.ts`, on both databases; FAT-10 passed with F1. FAT-14 came with skills (WA6): `apps/api/src/skills.test.ts` on both databases, `server/ai.test.ts`, and `tests/skills.spec.ts` in Chrome.

## F3: Durable

Needs: F1, G4.

1. Step state kept; waiting for approval or time; resume with a new permission check; organization flows. The contracts in `contracts/durable.ts` and by addition in `contracts/index.ts`. Done
2. What a step waits for kept on both databases (migration 77, `automation_waits`), with the repository's contract tests. Done
3. `wait`, `listen` with a timeout and `try` with `catch` in the runner; Ask for approval and its answer; the waits' ends as tasks of the queue; `schedule.every` and `.after`; organization flows as service accounts, asked again each time a run goes on. Done: `server/runner.ts`, `server/durable.ts`, `server/schedule.ts`, `server/durable.test.ts`
4. What a run waits for on its page, decisions in Activity, and the four steps in the editor. Done; the browser test `tests/flows-durable.spec.ts` is written

Proves: EVT-04's scenarios of F3 in `apps/api/src/flows-durable.test.ts`, on both databases, over HTTP and MCP.

## F4: Tables and agents

Needs: F3, X1 (and X6 for connections).

1. The contracts in `contracts/tables.ts` and `contracts/agents.ts`, and `answer` in a run's view, by addition. Done
2. What a flow on a table has seen of it, on both databases (migration 78, `automation_table_watches`), with the repository's contract tests. Done
3. The table starter, read as the flow's runner through `office.range.read`; Find records. Done: `server/tables.ts`, `server/tables.test.ts`
4. Flows offered to agents (`automation.agent.list`) and the adapter `protocols/a2a`; the step `automation.agent.send` through a connection. Done: `server/agents.ts`, `server/a2a.ts`, `server/connections.ts`, `server/a2a.test.ts`, `protocols/a2a/src/mapping.test.ts`
5. The table chosen by name in the starter and in Find records, the choice to offer a flow to agents, the steps' names. Done; the browser test `tests/flows-tables-agents.spec.ts` is written

Proves: F4's scenarios, and AGT-10 and AGT-11 for a step to an outside agent, in `apps/api/src/flows-tables-agents.test.ts`, on both databases, over HTTP and MCP; AGT-10 and AGT-11 passed with X6 in `apps/api/src/connections.test.ts`.

## WA4: The Workspace Agent and flows

Needs: WA2, F3. Decision [0033](../../docs/decisions/0033-flows-and-the-agent.md). With `modules/copilot` (its PLAN.md, WA4).

1. The port `FLOW_AGENTS` in the server core; the contracts in `contracts/judgment.ts`, the typed answer of the agent step, the agent on an answered decision, `schedule.on.any` in the definition's type, by addition. Done
2. What a flow on its agent's judgment watches and decided, on both databases (migration 186, `automation_agent_watches`), with the repository's contract tests. Done
3. The checks, the watch armed and disarmed, the question at the end of a burst, the run started, planned or left, `automation.judgment.list` and `automation.flow.judged`. Done: `server/judgment.ts`, `server/judgment.test.ts`
4. The starter "When my agent decides" and the step "Ask my agent" in the editor, what the agent decided on the flow's page. Done; the browser test `tests/agent-flows.spec.ts` is written

Proves: WAT-14 to WAT-16 and an approval by rule in `apps/api/src/agent-flows.test.ts`, on both databases, over HTTP and MCP.

## G4: Schedules in a named time zone

Needs: F1, G1, G2.

1. The settings of a schedule and its plan in `contracts/`; the checks of a cron starter in the verifier. Done
2. Turning on fixes the schedule; one waiting task per flow starts one run per planned occurrence; missed occurrences by policy; new time zone rules worked out again at start. Done in `server/schedule.ts`, on both databases (migration 166)
3. `automation.schedule.preview` and the schedule in a flow's view, over HTTP, MCP and the command line. Done
4. The page shows a schedule as the starter. Done; the form that edits it is open in the design
5. The runner and variable picker expose local day boundaries for scheduled lookups. The scheduled-run scenario in `server/durable.test.ts` checks late delivery across the 23-hour and 25-hour days. Draft scenarios cover calendar access and the subject of an individual message.

Proves: GAT-15 and GAT-16 for automation, GAT-17 for a schedule's calendar version, GAT-18 for schedules.

## AP6: Outside agents and tools in Chat

1. Done for HTTP and MCP. Administrators add a public A2A address, review its card and set the audience and mention places. The two-database tests in `apps/api/src/agent-connectors.test.ts` cover discovery, transport refusals, review and organization boundaries (AGP-080 to AGP-083).
2. Done. Admin › Connections › Outside services and agents lists agents and MCP servers, reads a public card for review, and sets the audience and mention places. See [the Admin reference](../../docs/ui/admin.md#agents-gemini-app-and-billing). The browser scenarios in `tests/agent-connectors.spec.ts` cover admission, a stale review, withdrawal and audience edits at desktop and phone sizes.
3. Built, in review (AP6 step 2b, #454). A mention creates one durable task. Follow an outside agent over A2A under the author's grant, or hand a mentioned tool to the author's Workspace Agent. Project states through Chat, show authorized readers the file reads recorded for the task, check the audience before posting an answer, and pass on cancellation (AGP-071, AGP-072, AGP-083 to AGP-088, CAT-60 to CAT-66). The repository contract covers duplicate delivery and stale updates on both databases. The HTTP and MCP tests exercise the real task and Copilot together, including allowing and refusing an outside write. The author grants access through Identity’s consent page. Identity issues a retry-safe task reference against Automation’s live record. A parked tool run releases its queue slot and can be followed after approval. The agent reads the thread and the named files with the task's bearer through the ordinary HTTP and MCP entry, held to the task's reach by the pipeline (#470). With the worker apart from the API, an approval of a mentioned tool's write fails with the reason until AP3. What is not settled is in [the design](DESIGN.md#open).

## BR8: Chat messages in Flows

The native Chat starter uses the existing message-created event. The editor selects a readable conversation and can filter its sender, text and structured app mention. When a large space has more members than its conversation preview lists, the sender selector reads that space’s full roster. The worker rechecks the current account, source and message. Only the original event references enter the run. See the [desktop scenario](../../tests/flows-chat-source.spec.ts).

The recipient action, preview and ordered rule conversion are implemented. A converted rule opens in the ordinary editor with its fixed source and target and its message and permitted file links. Native and outside delivery are qualified on both databases. A linked person can also start a Flow on their own verified mention in a selected Slack, Feishu, Lark or Discord app conversation. The signed delivery must follow the current activation. A held outside post checks the same activation and the speaker’s current link after reading credentials. A member of a paired space can select one of its active private Slack channels for ordinary signed messages. The channel source is checked again before each queued step. These posts preserve Slack mentions as plain text. The editor offers phrase filtering, and verification rejects a native app-mention condition on this source. Other ordinary outside channels and providers still need qualification.

## X9: Personal source connections

The Connections app contributes its Settings manager to private secretary chats. Members can connect an allowed service, check the selected account's tool catalog and return from OAuth to their unsent question. Replacing credentials issues a fresh grant for that logical connection. Both databases exercise private PKCE onboarding, connection withdrawal and the published connector/connection pair. The browser covers provider presets, account selection, testing, reconnection and removal. A deployment can qualify its own external accounts from the same UI.

## BP52: Data sync in Flows

Needs: BP30 (sensitivity labels), BP36 (Flows parity), BP51 (departments and delegated admin privileges). Issue #1195.

1. Added `departments.connections` and `departments.nodeGrants` delegated privileges in `platform/core/src/departments.ts`, BP30 label `rules` (`noExternalSharing`, `noDownload`) in `platform/core`, `modules/drive` and `modules/authorization`, and cross-module server-core ports (`FILE_LABELS`, `FILE_FRESHNESS_PORT`, `DATA_NODES_PORT`). Done.
2. Added migration 585 (`platform/database/src/schema/data-sync.ts`) across SQLite, PostgreSQL, memory and the workspace move tool (`platform/database/src/tools/move.test.ts`). Done.
3. Implemented three-layer data connections, published nodes with spoof-proof server-side `callerBindings`, strict parameterized SQL & SSRF-guarded HTTP execution (`server/data-sync-exec.ts`), immutable node versions, hierarchical `parentGrantId` grants with atomic cascading revocation, opt-in ad-hoc SQL, and all seven safeguards (`server/data-sync.ts`, `server/draft.ts`, `server/handover.ts`). Done.
4. Wired Copilot node discovery and invocation via `DATA_NODES_PORT` (`modules/copilot/server/data-nodes.ts`) and built GM3 UI across Admin Data Sync (`client/AdminDataSync.tsx`), Settings Personal Data Connections (`client/Connections.tsx`), Flows Editor/StepPanel/Run (`client/Editor.tsx`, `StepPanel.tsx`, `Run.tsx`), Drive Admin Labels (`modules/drive/client/AdminLabels.tsx`), and the Editor Freshness Bar (`platform/client-core/src/editor/Editor.tsx`) with EN + `zh-CN` catalogs. Done.

Proves: `modules/automation/server/data-sync-exec.test.ts`, `platform/database/src/tools/move.test.ts`, `apps/api/src/flows-data-sync-bp52.test.ts` (SQLite and PostgreSQL over HTTP and MCP), and `tests/flows-data-sync-bp52.spec.ts` + `tests/programs.spec.ts` in Chrome.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
