# Copilot: the workspace's own assistant

Status: design, written on 2026-11-20. Nothing of it is built.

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

Nothing of Copilot exists. An outside assistant can already use sixteen tools through MCP, and the document tools run on a headless Univer. Missing underneath: an execution context that also names the application and the person acted for (W2 built the context without them), authorization per resource (W5), configuration scopes for profiles and policy (W6), delegation (W9), and the models module, which calls every model by use (A1, [design/models.md](models.md)): Copilot's uses are `copilot.chat`, `copilot.fast` and `copilot.vision`.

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

Candidates for the first runtime, Codex among them, are compared against this table when package C1 starts. AG-UI is adopted if it shortens the way to this experience and left out if it does not. Both sit behind `AgentProvider` and the interaction adapter, so either choice can change later.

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

