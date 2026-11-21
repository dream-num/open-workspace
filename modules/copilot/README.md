# Copilot

The workspace's own assistant in the client: context from applications, an agent runtime behind a provider, tasks done as the person.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | C1, G8, V2, in the [roadmap](../../docs/roadmap.md) |
| Requirements | SUP-01 to SUP-03, COP-01 to COP-12, GLB-051, GLB-052; VOI-020 to VOI-023 |
| Read first | [Copilot](../../docs/design/copilot.md), [Gemini, measured](../../docs/ui/copilot.md), [voice input](../../docs/design/voice-input.md#7-copilot) |
| Depends on | `platform/*`, `modules/authorization`, `modules/admin`, `modules/identity` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started. Outside assistants use the MCP endpoint. |

## Owns

- `ContextEnvelope`, `ContextProvider`, `AgentProfile`, `AgentProvider`
- Sessions, runs, background tasks and their records
- The global entry and the entries inside applications

## Offers to others

- `copilot.context.resolve`, `copilot.profile.*`; the context provider contribution

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| C1.1 | Contracts and the module; the profile kept by the configuration service (SAT-03) | planned |
| C1.2 | The context protocol with a provider for sheets; acting as the person (SAT-02, SAT-04) | planned |
| C1.3 | One agent provider, chosen by the experience table of the design; the interaction adapter (SAT-01, SAT-05) | planned |
| G8 | The localization context and the clock in the context envelope; "next Monday" turned into a typed date, asking when it matters (GAT-28) | planned |
| V2 | Voice input in the composer through the use `copilot.voice`: spoken prompts marked, speaking during a run (VAT-01, VAT-02) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- One more client of the capability registry, with no tool list of its own
- What a page reports is a claim and is checked on the server
- A profile grants nothing
- Chat does not depend on this module
