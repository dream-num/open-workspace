# MCP adapter

Capabilities as tools for assistants and programs, at one endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, W9, X4 (annotations from each capability), X7 (toolsets, server instructions and skills, errors with a hint, [decision 0035](../../docs/decisions/0035-ways-in-for-agents.md)), in the [roadmap](../../docs/roadmap.md) |
| Requirements | MCP-01 to MCP-07, AGF-002, AGF-016 to AGF-020 |
| Read first | [Guide: MCP](../../docs/guides/mcp.md), [Architecture, section 15](../../docs/architecture.md#15-agents-mcp-and-automation) |
| Depends on | `platform/server-core`, `modules/identity` |
| Today | `protocols/mcp/src/mcp.ts`: Streamable HTTP, stateless; the capabilities served over MCP that can run now for the caller's organization, as tools named by the rule, in pages of 50 by name, each with `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` from its capability (`tools.ts`, X4); listed by toolset, `core` unless the address names others or `all` (`toolsets.ts`); the server's instructions and the skills core, sheets and documents, versioned with the server, by the skills extension (SEP-2640) and as resources, and as `workspace.skill.*` for clients that read none (`skills.ts`, `skills/`); a refusal as `isError` with the error as structured content and its hint naming tools; `idempotencyKey` on every command's tool; answers over 100,000 characters cut with a cursor that `workspace.result.continue` follows (`results.ts`); with accounts, apps sign in with OAuth (K1), and a sign-in missing or run out is 401 with `WWW-Authenticate` (X7). |

## Owns

- The endpoint, tool names from capability ids, paging, notice of a changed list
- Toolsets, the server's instructions and skills, refusals as tool results, cutting long answers
- The protocol revision supported, stated and tested

## Offers to others

- The MCP endpoint

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Tools come from capability definitions; names follow the namespace rule (AT-37) | done |
| W9 | Paging in the order of names, the list by the organization's services and the token, old calls refused with the reason, administration only where opened (AT-28, AT-29, AT-38, AT-50). List-change notifications need sessions, which the endpoint does not keep | done |
| X4 | Every tool annotated from its capability; a tool left out of MCP answers with its reason (AGF-002, AGT-01). The check that every capability says what the annotations need is `scripts/capabilities.mjs` | done |
| X7 | Toolsets with `core` by default; instructions and skills versioned with the server; refusals with detail, hint and retry advice; idempotency keys; answers cut with a cursor (AGF-016 to AGF-020, AGT-12 to AGT-16) | done |
| P1 | Resources and prompts of modules' content (MCP-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A scope on a tool is not permission on what a call names
- A token is never passed on to another system
