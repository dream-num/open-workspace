# MCP adapter

Capabilities as tools for assistants and programs, at one endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, W9, in the [roadmap](../../docs/roadmap.md) |
| Requirements | MCP-01 to MCP-07 |
| Read first | [Guide: MCP](../../docs/guides/mcp.md), [Architecture, section 15](../../docs/architecture.md#15-agents-mcp-and-automation) |
| Depends on | `platform/server-core`, `modules/identity` |
| Today | `protocols/mcp/src/mcp.ts`: Streamable HTTP, stateless; the capabilities served over MCP that can run now, as tools named by the rule; closed when accounts are on. |

## Owns

- The endpoint, tool names from capability ids, paging, notice of a changed list
- The protocol revision supported, stated and tested

## Offers to others

- The MCP endpoint

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Tools come from capability definitions; names follow the namespace rule (AT-37) | done |
| W9 | Authorization for programs, paging, list changes, long tasks (AT-13, AT-28, AT-38, AT-50) | planned |
| P1 | Resources and prompts (MCP-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A scope on a tool is not permission on what a call names
- A token is never passed on to another system
