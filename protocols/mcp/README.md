# MCP adapter

Capabilities as tools for assistants and programs, at one endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, W9, X7 (toolsets, server instructions and skills, errors with a hint, [decision 0035](../../docs/decisions/0035-ways-in-for-agents.md)), in the [roadmap](../../docs/roadmap.md) |
| Requirements | MCP-01 to MCP-07 |
| Read first | [Guide: MCP](../../docs/guides/mcp.md), [Architecture, section 15](../../docs/architecture.md#15-agents-mcp-and-automation) |
| Depends on | `platform/server-core`, `modules/identity` |
| Today | `protocols/mcp/src/mcp.ts`: Streamable HTTP, stateless; the capabilities served over MCP that can run now for the caller's organization, as tools named by the rule, in pages of 50 by name (`tools.ts`); with accounts, apps sign in with OAuth (K1). |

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
| P1 | Resources and prompts (MCP-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A scope on a tool is not permission on what a call names
- A token is never passed on to another system
