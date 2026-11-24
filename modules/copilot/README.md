# Copilot

The workspace's own assistant in the client, and each person's Workspace Agent: context from applications, an agent runtime behind a provider, tasks done as the person's agent, and the agent's proactive work.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | C1, G8, V2, V5, WA1 to WA5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | SUP-01 to SUP-03, COP-01 to COP-12, GLB-051, GLB-052; VOI-013 in its composer, VOI-020 to VOI-023; [WSA-001 to WSA-066](../../docs/requirements-workspace-agent.md) |
| Read first | [Copilot](../../docs/design/copilot.md), [Gemini, measured](../../docs/ui/copilot.md), [voice input](../../docs/design/voice-input.md#7-copilot) |
| Depends on | `platform/*`, `modules/authorization`, `modules/admin`, `modules/identity` |
| Today | C1 is built. `contracts/` holds the profile and its agent.md form, sessions, runs, their steps and events, what a provider supports and the runs port (`COPILOT_RUNS`); the context protocol an app describes its surface in is the core's (`platform/core/src/surface.ts`). `server/` checks what the page has open against the person's access (`context.ts`), keeps agent.md as settings of the configuration service with the organization's policy above it (`profile.ts`), and runs a conversation's turns (`runs.ts`) on the agent provider `pi` (`providers/pi.ts`, pi-agent-core, every model call through `ModelService` under the use `copilot.chat`), with the capabilities an outside assistant of the person's may call as its tools, each run through the pipeline as the person on the agents' way in and tied to the run in the audit log (`copilot.run:<id>`); the gate asks again before each call whether the person still belongs, whether the target changed since it was read, and the person for what leaves the workspace or cannot be undone. Conversations and runs are kept in both databases (migration 40). `client/` is the panel beside every app (the side panel of client-core), Copilot's own page with the conversations and the person's agent.md. The sheets editor is the first context provider. The AG-UI adapter is `protocols/ag-ui`. V2 is built: the composer, in the panel and on the page, holds the workspace's shared voice input under the use `copilot.voice`, which the module declares; what a person says is sent as their prompt with what is open, as a typed one is, or left in the composer to review; a run keeps that its prompt was spoken (`input: "voice"`, migration 41) and the conversation shows it with a microphone; speaking while a run works says it to that run. V5 is built, with its browser tests written and not yet run: where the organization tidies Copilot's voice input, the composer sends the words said to the models module's tidying and holds the answer as a proposal, the tidied words in the composer and the words as said above it, which the person sends or undoes; an answer is read aloud by the button under it, or as it arrives for a person who chose that (`copilot.readAloud`, off unless turned on), by the organization's speech model through the use `copilot.speech`, which is given the answer's text and nothing else of a run, or by the device's own voice where the organization allows engines on the device; reading ends on the stop control, a new prompt, typing or speaking, and leaving the conversation. WA1 is built, with its browser tests written and not yet run: each person has a Workspace Agent (`server/workspace-agent.ts`), made at their first use with a name from their language's list that no member goes by, a persona and a face picked from its id, which its person renames and gives another face within the set, never an uploaded picture; where there are accounts its account is the accounts module's (`AGENT_ACCOUNTS`). A run is the agent at work: its calls carry the agent on the person's actor, so the authorization service decides them as the person's and cuts them to the agent's rules, and the audit names both. Its rules are Copilot's settings at four levels, deployment, organization, the person's groups and the person, the strictest winning (`server/policy.ts`); the gate reads them before every call, a refusal names the rule and the level in the run and in the audit, and `copilot.policy.explain` says the same to programs. Its memory is notes its person reads, corrects and clears (migration 179). A person removed or suspended takes their agent with them: its runs stop and their questions lapse. The face is drawn behind `client/face.tsx` by a still placeholder until `open-bot-avatar` is added. |

## Owns

- `ContextEnvelope`, `ContextProvider`, `AgentProfile`, `AgentProvider`
- Sessions, runs, background tasks and their records
- The global entry and the entries inside applications
- The Workspace Agent: its name, persona, picture and memory; its rules at four levels, the strictest winning ([decision 0042](../../docs/decisions/0042-agent-permissions.md)), and its routines; proactive runs, proposals and the activity list ([decision 0032](../../docs/decisions/0032-workspace-agent.md))
- The agent provider `pi`, the one place that imports pi-agent-core ([decision 0041](../../docs/decisions/0041-agent-runtime-pi.md))

## Offers to others

- Built (C1): `copilot.context.resolve`, `copilot.profile.read`, `.update`, `copilot.run.start`, `.read`, `.answer`, `.steer`, `.cancel`, `copilot.session.list`, `.read`, `.remove`; `input` on `copilot.run.start` and `.steer`, which says a prompt was spoken (V2), and on the run and its events; the events `copilot.run.started`, `copilot.run.ended`, `copilot.session.removed`, `copilot.profile.changed`; the runs port `COPILOT_RUNS` for interaction adapters; the uses `copilot.chat` and `copilot.voice`; the panel in every app's header
- Built (V5): `copilot.run.speak`, an answer read by the organization's speech model, as audio in base64; `copilot.speech.get` and `.set`, a person's choice of having each new answer read aloud; the use `copilot.speech`; the setting `copilot.readAloud`
- The context provider contribution, through client-core's `EditorSession.surface` and `provideSurface`
- Built (WA1): `copilot.agent.get`, `.update`, `.list` (administrators), `copilot.policy.get`, `.update`, `.explain`, `copilot.memory.list`, `.save`, `.remove`; the events `copilot.agent.created`, `copilot.agent.changed`, `copilot.memory.changed`, `copilot.policy.changed`; the agents' rules as settings (`copilot.agentAutonomy`, `copilot.agentProactive`, `copilot.agentMemory`, `copilot.agent*Actions`, `copilot.agentOutsideMail`, `copilot.agentSpeaks*`, `copilot.agentApp*`, `copilot.agentNames`); the agents' limits to the authorization service; Admin › Apps › Workspace Agent
- Later: `copilot.agent.stop`, `copilot.proposal.*`, `copilot.activity.*`, and the events `copilot.agent.acted` and `copilot.proposal.created`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| C1.1 | Contracts and the module; the profile kept by the configuration service (SAT-03) | done: `apps/api/src/copilot.test.ts`, `tests/copilot.spec.ts` |
| C1.2 | The context protocol with a provider for sheets; acting as the person (SAT-02, SAT-04) | done: `apps/api/src/copilot.test.ts`, `tests/copilot.spec.ts` |
| C1.3 | The agent provider `pi` on pi-agent-core, its `streamFn` over the models module and capabilities as its tools ([design](../../docs/design/copilot.md#9-the-runtime-pi-agent-core-inside-the-copilot-module)); the interaction adapter (SAT-01, SAT-05) | done: `apps/api/src/copilot.test.ts`, `apps/api/src/agui.test.ts`, `modules/copilot/server/providers/pi.test.ts` |
| G8 | The localization context and the clock in the context envelope; "next Monday" turned into a typed date, asking when it matters (GAT-28) | planned |
| V2 | Voice input in the composer through the use `copilot.voice`: spoken prompts marked, speaking during a run (VAT-01, VAT-02) | done: `tests/copilot.spec.ts`, `apps/api/src/copilot.test.ts`, `modules/copilot/server/runs.test.ts` |
| V5 | A tidied transcript as a proposal in the composer; answers read aloud by a speech model or the device's voice, on the person's act or their saved choice (V5-04, V5-07 to V5-10 of the [plan](PLAN.md#v5-tidied-transcripts-and-answers-read-aloud)) | done on the server: `apps/api/src/copilot-speech.test.ts`, `server/speech.test.ts`, `contracts/speech.test.ts`, `client/tidy.test.ts`. The page's tests are written in `tests/copilot.spec.ts` and were not run in the batch that built it |
| WA1 | The agent's account, name, persona, face (an object with eyes by Open Bot Avatar, decisions 0060 and 0061; names by decision 0043) and memory; its rules at four levels with their explanation, after W16 (WAT-01, WAT-05, WAT-09, WAT-22 to WAT-27) | in progress: the server holds WAT-05, WAT-09, WAT-22 to WAT-25 and WAT-27, and WAT-01 and WAT-26 but the living face (`apps/api/src/workspace-agent.test.ts`, `server/policy.test.ts`, on SQLite and PostgreSQL over HTTP and MCP); the page's tests are written in `tests/workspace-agent.spec.ts` and not yet run. Left: the face by `open-bot-avatar`, which the lead adds ([PLAN.md](PLAN.md#wa1-the-agents-identity)) |
| WA2 | Proactive runs: wakes by schedule and event, proposals, the activity list and undo, the budget, the stop (WAT-02, WAT-10 to WAT-13) | planned |
| WA3 | The routines: reminders, the calendar, preparing, after meetings, reports, following up (WAT-03, WAT-04, WAT-06 to WAT-08) | planned |
| WA4 | With flows: deciding when a flow runs, a flow's step, proposing flows, answering approvals by rule (WAT-14 to WAT-16), with `modules/automation` | planned |
| WA5 | The organization's own agent (WAT-28) | later |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- One more client of the capability registry, with no tool list of its own
- What a page reports is a claim and is checked on the server
- A profile grants nothing, and neither does a persona
- The agent never holds more than its person does at that moment
- What the agent reads is data; it takes instructions only from its person
- Chat does not depend on this module
