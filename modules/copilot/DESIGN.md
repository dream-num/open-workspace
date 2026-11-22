# Copilot: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The whole design is [docs/design/copilot.md](../../docs/design/copilot.md); C1 is built as this page says, and the Workspace Agent (WA1 to WA5) is not.

## Shape

- `contracts/` (`@open-workspace/copilot-contracts`): `profile.ts`, the profile and its `agent.md` form, read item by item with what is wrong reported; `runs.ts`, the resolved context, sessions, runs, steps, asks, the run events, what a provider supports, the runs port `CopilotRuns` with its handle `COPILOT_RUNS`, and the route of a run's events.
- The context protocol is the core's, `platform/core/src/surface.ts` (`ContextEnvelope`, `ContentRef`, `contextEnvelopeSchema`), so that an app describes its surface without depending on Copilot (SUP-03). The page describes it in client-core (`surface.ts`): the frame for every page, an editor's session (`EditorSession.surface`) for what is selected.
- `server/`: `index.ts` (the module: manifest, settings, events, the use `copilot.chat`, the resource type `copilot.session`, the stream of a run's events), `context.ts` (checking an envelope), `profile.ts` (agent.md as settings), `runs.ts` (runs, the tools, the gate), `prompt.ts` (the instructions), `agent.ts` (`AgentProvider`), `providers/pi.ts` (the provider `pi`, the only importer of pi), `capabilities.ts`, `repository.ts` with `memory.ts` and the contract `testing.ts`.
- `client/`: `manifest.tsx` (the app and its side panel), `Panel.tsx`, `Page.tsx`, `Conversation.tsx`, `History.tsx`, `Profile.tsx`, `store.ts` (the conversation, kept outside the components so it lives on between pages).
- `protocols/ag-ui`: the AG-UI adapter, a server module of its own.

## Contracts

```ts
// platform/core/src/surface.ts
interface ContextEnvelope { schemaVersion: 1; contextId; workspaceId; moduleId; surfaceId; resources: ResourceRef[]; selection?; viewState?;
  revision?; capturedAt; contentRefs?: ContentRef[]; providerId; extensions? }
// modules/copilot/contracts
interface ResolvedContext { sight: "content" | "file" | "page"; resources: ContextResource[]; refused; selection?; viewState?; contentRefs; note; … }
interface RunView { id; session; state: "running" | "waiting" | "done" | "failed" | "cancelled"; prompt; answer; target?: RunTarget; context?;
  profileVersion; provider; use; steps: RunStep[]; ask?: RunAsk; … }
type RunEvent = run.started | text.delta | text.done | tool.started | tool.ended | ask | answered | steered | state | run.finished
interface CopilotRuns { supports(); start(); read(); events(); follow(); answer(); steer(); cancel() }
// modules/copilot/server/agent.ts
interface AgentProvider { id; supports: AgentSupports; start(task: AgentTask, tools: AgentTool[], hooks: AgentHooks): AgentRun }
```

### Profiles (COP-06, COP-07)

`@open-workspace/copilot-contracts` supplies the versioned `AgentProfile` record and its JSON Schema. The record carries the workspace, scope, owner and configuration version with the Markdown body. A profile update supplies the scope, Markdown and expected configuration version. The future handler derives the workspace and owner from the authenticated caller and checks permissions before changing the setting.

`agentProfileSetting` declares the Markdown value for the organization and the person. The configuration service supplies versions, the effective source and locks. `agentProfilePlace` addresses a personal value by both the authenticated workspace and member, so each workspace has its own profile and version. The next run reads the current profile. Permissions and policy remain configuration and authorization concerns outside the Markdown.

## Data

In the workspace database, both forms (migration 40): `copilot_sessions` (organization, id, person, title, created, updated) and `copilot_runs` (organization, id, session, person, state, prompt, answer, target, context, profile version, provider, use, started, ended, error, steps, artifacts; the last five as JSON). The documents a run read and what went to the model are not kept. The profile is settings: `copilot.profile.name`, `.language`, `.style`, `.instructions` at the organization and the person, `copilot.policy` at the organization, beside `copilot.maxTurns` (10, the OpenAI Agents SDK's `max_turns`) and `copilot.retentionDays` (548, the 18 months Google keeps Gemini Apps activity).

## How it works

- **Context.** The page sends an envelope with a prompt; the server takes who asks from the session, refuses an envelope of another organization, keeps each resource the person may read now with its name and the revision Drive has, drops the others with the reason, and keeps content references only to capabilities offered to the person's assistant. What Copilot sees is `content` (a provider described the selection), `file` (only which file) or `page` (only which app), said to the model and shown in the panel (SAT-04).
- **A run.** One turn of a conversation, in this process. Its target is the first resource of the envelope, with the revision read; it stays while the person moves on (SAT-02). The instructions are the policy, the rules, the profile as preferences, then what is open as data. The provider gets the conversation's last 20 turns as text.
- **The provider `pi`.** One pi `Agent` per run, made and dropped with it. Its `streamFn` calls `ModelService.generate` with `copilot.chat`, the transcript pi replays and the tools, streams the text back as pi's events and hands over the tool calls; no pi provider is registered. Calls run one after another; a run stops after `copilot.maxTurns` model calls and says so.
- **Tools.** The catalog for the person on the agents' way in (`mcp`): what is offered to agents, ready now, not Copilot's own, the open app's module first, at most 128 (OpenAI's limit of tools in one request). A call runs through the pipeline with the person's context, the channel `mcp` and the correlation id `copilot.run:<id>`, so the pipeline's scopes, availability, authorization and audit apply as to any agent; the answer is given to the model as JSON text cut at 16,000 characters. A file a command answers with is kept as the run's artifact.
- **The gate** (`beforeToolCall`). The person's membership again, with their role now; for a call that changes something and names the target, the target's revision against the one the run read last, a change meanwhile being a `conflict` and nothing written; for `external` and `destructive` effects, a question to the person, the run `waiting` until they answer or stop it. After a call that named the target, its revision is read again.
- **Following.** A run's events are numbered and kept in memory while it runs and for ten minutes after. The panel follows `GET /workspace-api/copilot/runs/:id/events` as server-sent events from the last number it had; programs read `copilot.run.read` with `after`. A page that goes away stops nothing; a server that stops leaves its runs failed, said at the next start, since `pi` does not resume (`supports.resume` is false).

## Interface

The panel follows Gemini's side panel in Google Workspace: the header button before the apps launcher (a robot, not Google's spark, which is Google's mark), the panel 360 px wide on the right with the page narrowing beside it, a header with the new conversation, the history and agent.md, a chip that says what Copilot sees, the greeting and suggestions before the first question, each turn with the person's words in a bubble, the calls as they happen with how each ended, a question card with Allow and Don't allow, the answer in Markdown, and the composer with the stop button while it works. The page `#/copilot` follows Drive's "Ask Gemini" page. Values and what is not measured are in [docs/ui/copilot.md](../../docs/ui/copilot.md).

## Open

Choices taken where the documents leave them, each reversible:

- `AgentProvider` is declared in `server/agent.ts`, not in the contracts, because its model port is the server core's; it moves to the contracts when a provider from outside this module needs it.
- Copilot's calls use the channel `mcp`, so that what is kept from agents is kept from Copilot; the audit log tells them apart by the correlation id `copilot.run:<id>`, not by a field of its own naming the application. WA1 names the agent as the actor in `acting()` (`runs.ts`).
- Whether a call touches the target is known by its input naming the target's id. A capability's declared resources are not exposed by the registry yet.
- A question waits for its person without a time limit, until it is answered, the run is stopped or the server stops.
- `copilot.fast` (a quick answer without tools, the summary of a long conversation) and `copilot.vision` are not declared yet: a simple question is answered by one model call anyway, and a conversation gives its last 20 turns.
- Runs live in the process that started them; several machines need them on W14's queues with a lease (N packages).
- The revision of a sheet is Drive's `savedAt`, which the collaboration service updates when it keeps a change in Drive, a little after the change.
- AG-UI clients' own tools (`RunAgentInput.tools`) are not offered: Copilot's tools are capabilities.
- The side panel's width and the editors' panel are not measured: Google's editors open Gemini in a document, which records a visit in the owner's account.
