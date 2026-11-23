# Copilot: the workspace's own assistant

Status: design, written on 2026-11-20. C1 is built (2026-11-22): sections 2 to 7 and 9 as [modules/copilot/DESIGN.md](../../modules/copilot/DESIGN.md) says, with [decision 0051](../decisions/0051-ag-ui-as-an-optional-adapter.md); the Workspace Agent (sections 5, 8, 10 and 11: its account, proactive runs, the four levels of rules, its face) is not.

This places the Copilot of the [supplement](../requirements-copilot-sites.md) on the platform. It answers SUP-01 to SUP-03 and COP-01 to COP-12, and the scenarios SAT-01 to SAT-05. The supplement says what Copilot must do; this says where each part sits, what it relies on and in which order it can be built.

## 1. Three ways an agent meets the workspace

| Way | Who starts it | Reaches the workspace through | State |
| --- | --- | --- | --- |
| An outside assistant | A program the person runs elsewhere | The MCP endpoint | Built, for a workspace of one's own ([guides/mcp.md](../guides/mcp.md)) |
| Copilot | A person, inside the client | The Copilot module, which calls capabilities for them | This design |
| A flow | A starter | The automation engine ([automation.md](automation.md)) | Design |

All three choose from the capability registry and go through the execution pipeline. None has a tool list of its own (COP-09). Copilot is therefore not the way agents get in; it is one client of the same capabilities, and Sites or any other module can be driven by an outside agent without it (SUP-02, SAT-01).

**Chat is something else.** Workspace Chat is people writing to people. It does not store its messages as agent sessions and does not depend on Copilot or on AG-UI (SUP-01). The planned [Chat bot integration](../../modules/chat/DESIGN.md#apps-events-and-agent-tasks) starts an authorized task from a thread through an optional adapter.

## 2. Parts

| Package | Holds | Depends on |
| --- | --- | --- |
| `copilot-contracts` | `ContextEnvelope`, `ContextProvider`, `AgentProfile`, `AgentProvider`, sessions, runs and tasks | Core |
| `copilot-client` | The global entry and the entries inside applications, collecting context, showing progress | `copilot-contracts`, `client-core` |
| `copilot-server` | Resolving the profile in effect, building the authorized context, running the agent, recording tasks | `copilot-contracts`, `server-core` |
| `protocol-ag-ui` | The mapping between Copilot's own run, tool, state and feedback events and AG-UI's | `copilot-contracts` |

An application does not depend on Copilot. It registers a context provider and its capabilities through the public SDK, and Copilot reads what is registered (SUP-03). Core does not know Copilot exists.

## 3. The three contracts

**Context: what the person is looking at.** `ContextEnvelope` is Copilot's own versioned contract with a runtime schema, not a prompt format (COP-02). It names the surface, the resources as `ResourceRef`, the selection and view state, the revision and when it was taken, and references to content instead of the content.

- An application contributes through a `ContextProvider`, a new extension point of the client ([architecture.md, section 13](../architecture.md#13-extensibility)). An application without one still gets the general Copilot, which says that it does not see the application's content (COP-03, SAT-04).
- **What the page reports is a claim.** Organization, user, resources and available actions in an envelope are checked on the server; who is acting comes from the session, and what they may do is worked out again (COP-02).
- **Environment first, content on demand** (COP-04). Copilot reads metadata, then asks for content through authorized queries. It never reads every open page, the chats or the whole workspace because it is "global". Policy says which modules, resource types and ranges may reach a model at all.
- **The active context and a task's target are two things** (COP-05). Moving to another page changes the first. A task that has started keeps its target resource and the revision it read; before it writes, target and revision are checked again, and a conflict is shown, not written over (SAT-02).

**Agent: who does the thinking.** An `AgentProvider` connects an agent runtime, the workspace's own, a company's or a third party's, and declares what it really supports: streaming, tool calls, state updates, cancelling, resuming (COP-08). Adapting a protocol and adapting a model are separate. Where a provider lacks something the client steps down and says so.

**Interaction: how a run is shown.** Copilot defines its own meaning for a run starting and ending, a tool being called, state changing, the person being asked. AG-UI is one adapter for that, optional (COP-11). AG-UI is an open, event-based protocol for connecting agents to the applications people use; it covers the layer between agent and person, as MCP covers agent and tools and A2A agent and agent. It does not define the context schema, the profile, a site's files or a sheet binding, and it is not the business event bus. Business services never import its SDK, so turning the adapter off touches nothing else (SAT-05). The AG-UI version supported is fixed and tested (STD-02).

## 4. The profile: `agent.md`

An `AgentProfile` is a Markdown body, the instructions a person can read and edit, plus structured data: protocol version, scope, version, owner (COP-06). It is kept by the configuration service, not as a file on a server, and can be exported and imported as Markdown.

- Scopes are the configuration service's ([architecture.md, section 12](../architecture.md#12-configuration-environment-and-admin)): the organization's default and its constraints, then the person's own within what the organization leaves open. The client shows the profile in effect and where each part comes from (COP-07, SAT-03).
- **A profile grants nothing.** It cannot give access to data, open a tool or override a policy.
- The name is this project's convention. It is not part of AG-UI, and it is not the repository's `AGENTS.md`, which tells coding agents how to work on the code.

## 5. Running

- **As the person's agent, by delegation** (COP-10, WSA-002, [decision 0032](../decisions/0032-workspace-agent.md)). Each person's Copilot is their Workspace Agent: an account of the kind `agent` bound to them, with a name, a persona and a picture. The execution context names the agent as the actor, Copilot as the application, the person it acts for and the task. Every call goes through the pipeline and is checked with the intersection of the person's permission at that moment, the agent's autonomy and the organization's policy, again on retry and on resume. An organization's background automation uses a service principal and never inherits a conversation's identity.
- **Proactive runs** ([requirements-workspace-agent.md](../requirements-workspace-agent.md)). Besides conversations, the agent runs on its own as tasks on the queues, woken by a schedule and by events, through the use `copilot.autonomous`; what affects others waits as a proposal unless its autonomy allows it, and every act is in its activity list, undone from there where it can be.
- **Across modules.** The page a task starts from gives context and does not fence the task: from a sheet, Copilot can call Sites if Sites is installed, enabled and allowed. A missing or unconfigured module is an explained result; Copilot does not install or switch on anything (COP-09).
- **Sessions, runs, background tasks and what they produce are four things** (COP-12). A client that disconnects has not cancelled a task and has not finished it. States are running, waiting for input, failed and done; cancelling, reconnecting and resuming are offered as far as the provider supports them. A task record keeps its target, its context references, the profile version used and references to what it produced, under the retention policy. It does not keep whole documents or model inputs by default.
- Progress events of a run are not business events. Only events with a business meaning enter the automation bus.

## 6. Today, and what it needs

**Today (C1).** Copilot answers in a panel beside every app and on its own page; an outside assistant, the command line and flows reach the same runs through its capabilities, and an AG-UI client through `protocols/ag-ui`. The context protocol is the core's, the sheets editor its first provider; a run acts as the person through the pipeline on the agents' way in, on pi-agent-core with every model call through the models module; the person's agent.md and the organization's policy are settings. What follows is how the design stood before C1, kept for the steps after it.

Before C1, nothing of Copilot existed. An outside assistant can already use sixteen tools through MCP, and the document tools run on a headless Univer. Missing underneath: an execution context that also names the application and the person acted for (W2 built the context without them), authorization per resource (W5), configuration scopes for profiles and policy (W6), delegation (W9), and the models module, which calls every model by use (A1, [design/models.md](models.md)): Copilot's uses are `copilot.chat`, `copilot.fast` and `copilot.vision`.

| Step | Delivers | Passes |
| --- | --- | --- |
| C1, after W5, W6 and W9 | The module with its contracts; one agent provider, chosen as section 7 says; the context protocol with a provider for sheets; profiles for the organization and the person; an interaction adapter | SAT-01 to SAT-05 |
| Later | Providers for more applications and more agent runtimes | |

## 7. What the experience has to be

The owner's measure for the agent runtime and for AG-UI is the experience: what most people need from an assistant in their workspace. That is settled first, and a runtime is chosen by how well it delivers it.

| A person expects | Which means |
| --- | --- |
| It knows what I am looking at | Context providers, and saying so when it does not know (COP-03) |
| I see what it is doing | Text as it is written; every tool call shown with its target as it happens |
| It asks before doing what cannot be undone or what leaves the workspace | Confirmation on steps marked `external` or `destructive` |
| Its changes appear in the document I have open | Writing through the collaboration path, as a participant |
| I can stop it and take a change back | Cancelling a run; each change by an agent is one step in the version history |
| It works across applications | The capability registry, not a list per application |
| A simple question gets a quick answer | No agent loop where one answer does |

The first runtime is chosen: `pi-agent-core` ([decision 0041](../decisions/0041-agent-runtime-pi.md)), compared against this table on 2026-11-22 with the Vercel AI SDK's own loop, the OpenAI Agents SDK, Mastra, LangGraph.js and Codex. Section 9 says how it is built in. AG-UI is adopted if it shortens the way to this experience and left out if it does not. Both sit behind `AgentProvider` and the interaction adapter, so either choice can change later.

| A person expects | What gives it, with pi |
| --- | --- |
| It knows what I am looking at | The context envelope, made into the run's first messages by `transformContext`; pi knows nothing of it |
| I see what it is doing | pi's `message_update` (`text_delta`) and `tool_execution_start`, `_update`, `_end`, turned into Copilot's run events |
| It asks before what cannot be undone or leaves the workspace | `beforeToolCall`, which asks the agent's rules (section 10) and turns ask first into a proposal |
| Its changes appear in the document I have open | Its tools are capabilities, which write through the collaboration path as a participant |
| I can stop it and take a change back | `abort()` for the stop; `afterToolCall` records each act with what undoes it |
| It works across applications | The tools are the capabilities its principal may call, from the registry |
| A simple question gets a quick answer | One request with no tools when `copilot.fast` finds the question needs none; pi's loop only when tools are |

## 8. Many agents at once

Every member has an agent and proactive mode is on by default, so the design has to hold when all of them work (WSA-054 to WSA-057). The load of an agent is not a process or memory: it is model calls, and those go out to a provider or a company's model server through the models module's queues. What keeps it in hand:

| Measure | What it does |
| --- | --- |
| Woken, never running | An agent is a row with a cursor, its memory and its rules. A wake is a short task on W14's queues; nothing stays up between wakes, so a thousand idle agents cost a thousand rows |
| Nothing new, no call | A wake reads the events since its cursor. Rules decide first (a to-do due tomorrow needs a reminder, not a model); the fast use `copilot.fast` sorts what is left; `copilot.autonomous` is called only to write or decide something that matters |
| Done once, read by many | Minutes, a thread's summary, a source's passages and entities are made once for the organization by their modules and read by every agent; an agent adds only its person's part |
| Bursts taken together | Events on one source within a short time are taken in one wake; daily work is spread over its window with jitter |
| People before background | Conversations run at interactive priority, wakes at batch priority, on the same queues; under load the background waits and says so (WSA-055) |
| Budgets and shares | Each agent has a daily budget and each organization a share of each connection (A2, W14); a spent budget leaves rules only until the next day |
| Stable prompts | The persona, the profile and the tool list form an unchanging prefix, so providers that cache prompts charge less for it |
| Scale out | Wakes are I/O-bound and run on the worker role, which runs on as many machines as needed (N5); the limit is the provider's rate, which the connection's queue respects |

A small organization runs all of it in the one process of a single machine; a larger one adds worker machines. The same measures apply from the first package, so growing is a matter of configuration, not of a new design. A load test with a simulated model proves WSA-054 before each release, and an organization can turn proactive mode on for a group first.

## 9. The runtime: pi-agent-core inside the Copilot module

[Decision 0041](../decisions/0041-agent-runtime-pi.md) has the reasons. The provider is `pi`, one `AgentProvider` in `modules/copilot/server`; nothing else imports pi.

```text
Copilot panel / a wake on W14 / a flow's agent step
        │  a run: who (the agent, for its person), the use, the context, the target
        ▼
modules/copilot/server ── AgentProvider "pi"
        │  new Agent({ initialState: { systemPrompt, tools, messages }, streamFn, beforeToolCall, afterToolCall,
        │              transformContext, finishTurn })
        ├─ streamFn ─────────► ModelService.generate (use, messages, tools, onText, signal)
        │                       └─ the models module: connection, queue, fallbacks, budget, usage (A1, A2)
        ├─ tools ────────────► capabilities the agent may call, by the catalog, narrowed by its rules
        │                       └─ each call: the execution pipeline, as the agent for its person (WSA-002)
        ├─ beforeToolCall ───► the rules in effect (section 10): allowed, ask first → a proposal, forbidden
        ├─ afterToolCall ────► the activity list with what undoes it; the audit
        └─ events ───────────► Copilot's run events ─► the panel, and AG-UI where it is used
```

- **One `Agent` per run.** The run's record holds its messages, under the retention policy; the pi `Agent` is made from it for the run and dropped at its end. A background wake is a short task on W14's queues, so nothing of pi stays in memory between wakes (section 8).
- **The model call.** `streamFn` turns pi's transcript into the models module's messages, calls `generate` with the run's use (`copilot.chat` in conversation, `copilot.fast` to sort and `copilot.autonomous` to act in the background) and `onText`, and gives pi its assistant events: `start`, `text_delta`, the tool calls when the answer has them, and `done` or `error`. pi never holds a key, and no pi provider is registered.
- **Tools.** Each capability becomes one pi tool with its id, its description and its input schema; `execute` runs it through the pipeline with the run's context and the signal, and returns its result as text and as `details`. A capability that runs as a task gives its task's id at once and its result in a later turn. Arguments are checked by pi against the schema and again by the pipeline.
- **Steering and stopping.** What its person says during a run goes in with `steer`; what comes after with `followUp`; the stop of WSA-032 calls `abort()` on every run of the agent, which also aborts the model call through the signal.
- **Long conversations.** `transformContext` drops or summarizes the oldest turns before the window fills, with the summary written by `copilot.fast` and kept in the run's record.

## 10. What the agent may do: four levels

[Decision 0042](../decisions/0042-agent-permissions.md) has the reasons, the requirements are WSA-060 to WSA-066.

```text
the person's access at this moment (authorization, W5)
   ∩ the deployment's rules     ceiling or fixed
   ∩ the organization's rules   ceiling or fixed, within the deployment's
   ∩ each of the person's groups' rules, set by the group's administrators (W16), within the organization's
   ∩ the person's own rules     narrowing only
   = what the agent may do now, for this call: allowed, ask first, or forbidden, and why
```

- **Kept as settings.** Each rule is a setting of the Copilot module with a layer for the deployment, the organization, each group and the person; the configuration service already keeps ceilings, locks, versions and history, and says where a value comes from. W16 provides the group layer for settings that declare it. The first rule is `copilot.agentExternalActions`, with the ordered values `forbidden`, `ask` and `allowed`. WA1 can add other narrowing rules to this service.
- **Composed by the strictest.** For a kind of act: forbidden, then ask first, then allowed; for limits, the smallest; for lists, what all of them allow. A person in two groups gets the stricter of the two for every rule.
- **Asked at the gate.** `beforeToolCall` gets the capability's id, effect, app and target, asks the composed rules and gets an answer with its reason; the answer is cached per run for a few seconds, and dropped on `copilot.policy.changed`, so a change applies from the next call.
- **Explained.** `copilot.policy.explain` gives, for an agent and a capability or a kind of act, the rule in effect and the level and setting it comes from. The person's settings and Admin are drawn from it.

## 11. Its face and its name

[Decision 0043](../decisions/0043-agent-faces-and-names.md) for names, [decision 0061](../decisions/0061-the-agents-face-is-an-open-bot-avatar.md) for the face.

- **The face.** An object with a pair of eyes, drawn by `open-bot-avatar` (MIT) from a definition: one outline in a box of 100 by 100 and where the eyes sit. The Copilot module ships the set of definitions as data, the package's seven and the sixteen of its gallery, and the server checks each with `validateAvatar` before it is stored or drawn. The agent keeps a shape's id, a body color and an eye color; the first ones are picked from the agent's id, and its person changes them within the set and the colors, with a draw at random and a reset. The face is never fetched from an outside service, and there is no upload ([decision 0060](../decisions/0060-the-agents-face-can-be-adjusted.md)).
- **Names.** Twelve per language in the Copilot catalogs (English: Mochi, Pixel, Nova, Atlas, Juniper, Echo, Orbit, Sage, Biscuit, Comet, Kiwi, Tofu), replaced or extended by the organization, checked against the directory so that no agent takes a member's name, and shown with whose agent it is.
- **Alive on the page.** A face component of the client core mounts the package's canvas renderer, loaded apart from the first script (about 30 KB gzip) and pinned to one exact version; it shows the still SVG first and puts the living face in its place once loaded. The state comes from the run's events: `thinking` while a model is asked and nothing has come back, `working` while it uses tools or writes, `waiting` when it needs its person, `blocked` when it cannot go on, `done` once when a run ends, otherwise `idle`; the mood is `happy` when it greets and when what it did was accepted. Its eyes follow the pointer; where the agent is met, the first run and the panel, it can be turned by dragging, and in lists it cannot. Listening and speaking have no state: the input shows them, and the face looks at its person. In the header button, the panel, the Agent page, mentions and lists it is the same face at its size.
- **Still elsewhere.** The server draws the still SVG with the same package, which needs no DOM, for mail, notifications, exports and outside clients; the page keeps the still with reduced motion and for an agent that is switched off or suspended. Kept stills of every shape and state are the test an upgrade of the package is read against.
