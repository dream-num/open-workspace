# 0035 Ways in for agents: MCP for every agent, the command line for agents with a shell, toolsets, skills from the server, errors with a hint

Date: 2026-11-21. Status: accepted for the direction, by the owner's question of that day; formats are proposed.

## Context

The owner asked whether agents should reach the workspace by MCP or by the command line, pointed to Univer Workspace's reference implementations of both, and asked what agents should do with errors ([requirements-agent-friendly.md](../requirements-agent-friendly.md), version 1.4). Decision 0028 already makes both from one catalog. Univer Workspace (its repository's `apps/cli`, `apps/mcp` and their designs) went this way:

- its command line, `uvw`, is written for agents first: no prompt ever, a login in two steps without polling, `--json` everywhere, exit code 4 for "sign in", skills shipped with the command line and read with `uvw skills get`, no global default that concurrent agents could overwrite;
- its remote MCP server came later, because most of its users' agents (in chat apps, on phones) have no shell: an address and one sign-in, no install;
- tools are grouped in toolsets chosen in the address (`core` by default), annotated, in a fixed order, with short descriptions that lead with the key point;
- errors are `isError` with `{code, message, detail}`, a sign-in that failed is HTTP 401 rather than a tool error, a missing scope names the scope, and a write with an unknown result asks for a retry with the same idempotency key;
- results are cut at 100,000 characters with a cursor; binaries are links;
- skills reach MCP clients through the MCP skills extension, with a tool that reads the same bytes for clients without it, and server instructions carry the rules for clients that read neither.

## Decision

1. **Both, from the one catalog, each for whom it fits.** MCP is the way for every agent, and the endpoint is part of the workspace server, so a self-hosted deployment has it with nothing to install. The command line is the way for agents that run commands, scripts and CI; it keeps no tool list in their context and composes with other commands. A person's "Connect an AI assistant" page gives both.
2. **Toolsets on MCP**, `core` by default, others by module or purpose in the address; scopes and access, not toolsets, decide what is allowed.
3. **Guidance from the server**, versioned with it: server instructions, MCP skills with a fallback tool, and `open-workspace skills get` on the command line, from the same files.
4. **One error shape everywhere**: `code`, `message`, `detail`, `hint`, `retryable`, `retryAfter`; 401 for sign-in on MCP and exit code 3 on the command line, as X2 already has; unknown results retried with the same idempotency key.
5. **Results that fit**: cut at 100,000 characters with a cursor, binaries as download addresses.
6. **Not taken from it**: Univer Workspace runs code a model writes on its server; decision 0002 keeps this workspace from doing so. Its personal access tokens that never expire are not followed either: tokens here are OAuth grants that an organization can limit and revoke (decision 0023).

## Consequences

- The roadmap gets X7: toolsets, server instructions and skills, the "Connect an AI assistant" page, the error fields `hint` and `retryable`, results cut with a cursor.
- `platform/core`'s standard error gains `hint`, `retryable` and `retryAfter` by addition, in a commit of its own.
- The command line gains `skills get` and `skills list`; its exit codes stay those of X2.
