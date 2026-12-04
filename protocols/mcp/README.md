# MCP adapter

Capabilities as tools for assistants and programs, at one endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, W9, T1, X4 (annotations from each capability), X7 (toolsets, server instructions and skills, errors with a hint, [decision 0035](../../docs/decisions/0035-ways-in-for-agents.md)), in the [roadmap](../../docs/roadmap.md) |
| Requirements | MCP-01 to MCP-07, AGF-002 |
| Read first | [Guide: MCP](../../docs/guides/mcp.md), [Architecture, section 15](../../docs/architecture.md#15-agents-mcp-and-automation) |
| Depends on | `platform/server-core`, `modules/identity` |
| Today | With a task credential provider, connectors can initialize, discover tools and call them through task-bound admission. A result ticket belongs to the same task. An authentication challenge includes the shared `sign_in` resolution in JSON-RPC error data. `protocols/mcp/src/mcp.ts`: Streamable HTTP, stateless; `initialize` server information carries the caller's organization name in `serverInfo.title` (AGF-030); the capabilities served over MCP that can run now for the caller's organization, as tools named by the rule, in pages of 50 by name, each with `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` from its capability's effect, idempotency and reach (`tools.ts`, X4); a call of a tool left out of MCP answers with the capability's reason; with accounts, apps sign in with OAuth (K1). Office tools use the same registry for slide content, smart-table records, whiteboard elements and exports to Drive (T1). MCP serves the core toolset by default, selected toolsets by path or query, versioned skills and instructions, error guidance, and principal-bound result continuations and downloads. X9: the skills are the server's registry (`SERVER_SKILLS`), to which this adapter's three are added like every part's; `skills/list`, `skills/get`, the resources and `workspace.skills.list` and `.get` answer by the caller, so a skill for administrators exists only for a caller who may administer. |
## Owns

- The endpoint, tool names from capability ids, paging, notice of a changed list
- The protocol revision supported, stated and tested

## Offers to others

- The MCP endpoint

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Tools come from capability definitions; names follow the namespace rule (AT-37) | done |
| W9 | Paging in the order of names, the list by the organization's services and the token, old calls refused with the reason, administration only where opened (AT-28, AT-29, AT-38, AT-50). List-change notifications need sessions, which the endpoint does not keep | done |
| X4 | Every tool annotated from its capability; a tool left out of MCP answers with its reason (AGF-002, AGT-01). The check that every capability says what the annotations need is `scripts/capabilities.mjs` | done |
| T1 | Expose Office content and export capabilities through the registry and enforce the caller’s file permissions | done ([acceptance](../../modules/office/T1-acceptance.md)) |
| P1 | Resources and prompts (MCP-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A scope on a tool is not permission on what a call names
- A token is never passed on to another system
