# 0041 The agent runtime is pi-agent-core, behind `AgentProvider`, with every model call through the models module

Date: 2026-11-22. Status: accepted, by the owner's request of that day to evaluate the pi agent SDK as the base of the Workspace Agent; the names in code are proposed.

## Context

The Copilot design leaves the first agent runtime open: it is chosen against the experience the owner set ([design/copilot.md](../design/copilot.md), section 7), sits behind `AgentProvider`, and can be replaced later. The owner asked whether the Workspace Agent ([decision 0032](0032-workspace-agent.md)) can stand on the pi agent SDK.

Pi is a TypeScript agent toolkit, MIT, maintained by Earendil Works since May 2026 (`earendil-works/pi`, packages under `@earendil-works/*`, version 1.6.0 on 2026-11-20, Node 22.19 or newer). It comes in layers:

| Package | Does | Taken |
| --- | --- | --- |
| `pi-agent-core` | The agent loop: tool calling with arguments checked against their schemas, events for every step, steering and follow-up messages, abort, hooks before and after each tool call, a hook before each request and at each turn's end, context transformation | Yes |
| `pi-ai` | One API over many providers (OpenAI, Anthropic, Google, Bedrock and more), with the types the loop speaks | Its types and event stream only; no provider |
| `pi-schema` | Schema builders for tools | Only as `pi-agent-core` needs it; tools come from capabilities' JSON Schemas |
| `pi-coding-agent` | A coding agent with read, bash, edit and write tools, sessions and extensions | No |
| `pi-durable` | Durable conversations, tasks and documents | No |
| `pi-web-ui`, `pi-tui` | Chat components for the web and the terminal | No |

What the workspace already holds decides most of this. The models module is the only place that calls a model ([decision 0018](0018-models.md)); the server runs no code a client or a model sends ([decision 0002](0002-document-tools.md)); long work is a task on W14's queues ([decision 0021](0021-tasks-events-and-audit.md)); every tool an agent may use is a capability (COP-09). Pi says itself that it has no permission system and runs with the rights of whoever starts it: that is what the workspace has to bring.

The alternatives weighed:

| Runtime | For | Against |
| --- | --- | --- |
| `pi-agent-core` | Small (about 340 KB), one dependency layer; the model call is a function the host supplies (`streamFn`); a gate before every tool call that can refuse with a reason (`beforeToolCall`); steering a run while it works; events that map one to one onto what Copilot shows; an active project with a 1.x release | `pi-ai` comes with it and installs the providers' own SDKs (OpenAI, Anthropic, Google GenAI, AWS Bedrock), unused here; its own types for messages beside the models module's |
| The Vercel AI SDK's tool loop, already in the models module | Nothing new to install | The SDK stays inside `modules/models` by A1's rule; using its loop in Copilot would either break that or put the agent loop in the models module, where it does not belong |
| OpenAI Agents SDK, Mastra, LangGraph.js | Rich: handoffs, workflows, graphs | Each brings its own model layer, memory, workflow engine or server; the workspace has all three already, and each would have to be held away from calling models itself |
| Codex, as the design named | A strong coding agent | Built to run commands and change files on a machine, which decision 0002 rules out on the server |
| A loop of the workspace's own | Exactly what is needed | Steering, parallel tool calls, partial results and the edge cases of a loop are work pi has already done |

## Decision

1. **`pi-agent-core` is the first runtime**, as the `pi` provider of `AgentProvider` in `modules/copilot/server`. Nothing outside that module imports it, as no type of the AI SDK leaves `modules/models`. It is pinned to one exact version, with `pi-ai` and `pi-schema` at the same version.
2. **Every model call goes through the models module.** The provider gives the loop a `streamFn` that calls `ModelService.generate` with the run's use (`copilot.chat` in conversation, `copilot.fast` and `copilot.autonomous` in the background), the messages, the tools and `onText`, and turns what comes back into pi's assistant events. No pi provider is ever registered, no key reaches pi, and the connections' queues, fallbacks, budgets, policies and usage records apply to the agent as to every module (A1, A2).
3. **Its tools are capabilities, and only capabilities.** Each run gets the capabilities its principal may call, as the catalog lists them for the agent, narrowed by the agent's permissions ([decision 0042](0042-agent-permissions.md)), each with its JSON Schema. A tool call runs the capability through the execution pipeline as the agent, for its person. Pi's coding tools, file system and shell are not used.
4. **`beforeToolCall` is the agent's gate.** Before every call it asks the policy in effect at that moment: allowed runs; ask first becomes a proposal (WSA-012) and the run waits or goes on without it; forbidden is refused with the rule and the level that set it, which the model reads and the audit keeps. `afterToolCall` records the act in the activity list with what undoes it.
5. **The run is the workspace's.** A run is a session record of the Copilot module, with its messages kept under the retention policy; the pi `Agent` is made for a run and dropped after it, so a background wake is a short task on W14's queues and nothing of pi stays in memory between wakes (WSA-054). Abort is Copilot's stop (WSA-032); `steer` carries what a person says during a run (VAT-02); `followUp` queues what comes after; `transformContext` keeps a long conversation inside the model's window; events become Copilot's run events, and through them AG-UI's.
6. **Not taken**: `pi-coding-agent`, `pi-durable`, `pi-web-ui`, `pi-tui`, and every provider of `pi-ai`. A later runtime, a company's own or another, comes as another `AgentProvider` and changes nothing else.

## Consequences

- C1 builds the `pi` provider and the adapter from `ModelService` to `streamFn`; WA1 and WA2 run on it.
- The root `package.json` gets `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai` and `@earendil-works/pi-schema` at one exact version, with C1, and `docs/licenses.md` lists them and what `pi-ai` installs with them: `openai` and `@google/genai` (Apache-2.0), `@anthropic-ai/sdk` (MIT), `@aws-sdk/client-bedrock-runtime` (Apache-2.0) and their own dependencies. They are installed and never loaded: `pi-ai` loads a provider only when one is asked for, and none is. If their size in the installed package matters later, C1 looks again at whether `pi-ai` can be replaced by its types alone.
- Pi's 1.x releases move fast; the adapter is the one place that knows pi's types, so an upgrade touches one file and its tests.
- The design's section 7 records the choice; section 9 describes how a run is built.
