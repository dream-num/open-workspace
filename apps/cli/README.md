# Command line

The workspace from a terminal, over the HTTP API.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W9, X2, EN3 (`backup`, `backup verify`, `restore`), X7 (skills, errors with a hint, [decision 0035](../../docs/decisions/0035-ways-in-for-agents.md)), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-04, MCP-05, ADM-06, AGF-005, AGF-006, AGF-016, AGF-018, AGF-019 ([every app for programs and agents](../../docs/requirements-agent-friendly.md)) |
| Read first | [Architecture, section 7](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline), [the MCP guide](../../docs/guides/mcp.md#from-a-terminal) |
| Depends on | `platform/core` for the routes; the server's OAuth and HTTP API at run time |
| Today | `src/cli.ts` with `src/main.ts`, run as `pnpm cli`: every capability served over HTTP as a command made from the catalog (`drive folder create --name Plans`), with `--help`, `--table`, `--wait` and exit codes by the kind of refusal; `login` with a device code, `logout`, `capabilities`, `call`, `files` with `upload` and `download`, `task`, `events tail`, `skills list` and `skills get <name>` from the server (X7); a refusal as `code: message` with a hint in the command line's terms, or JSON with `--json`; every generated command that changes something sent with an idempotency key, and one that got no answer said to be unknown with the key to run it again with; without a sign-in, a workspace of one's own. Tested against a server of its own (`src/cli.test.ts`) and against the real one (`tests/cli.spec.ts`). |

## Owns

- Signing in from a terminal and keeping the tokens
- The commands, each a call of a capability

## Offers to others

- `pnpm cli <command>`; `open-workspace` as the package's command

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W9 | Signing in, and commands for the capabilities served over HTTP | done |
| X7 | `skills list` and `skills get`; refusals with their hint and `--json`; a key on every change and a result that is unknown said so (AGT-13, AGT-15) | done |
| X2 | A command per capability from the catalog, `open-workspace <module> <noun> <verb>`; JSON in and out, exit codes from the standard errors, `--wait`, `events tail`; files up and down; a workspace of one's own (AGT-07). Paging follows when capabilities page with a cursor; `sites` and `mail` commands with their modules | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No implementation of its own: the same capabilities, the same checks
- No dependencies beyond Node's own and `platform/core`
