# Command line

The workspace from a terminal, over the HTTP API.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | FR1 (the first set-up), W9, X2, EN3 (`backup`, `backup verify`, `restore`), X7 (skills, errors with a hint, [decision 0035](../../docs/decisions/0035-ways-in-for-agents.md)), BP41 (`install`, `upgrade`, `license set`, `firewall`, `https`), BP44 (`--mail-dir`, checkpointed `upgrade` with automatic and manual `--rollback`), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-04, MCP-05, ADM-06, AGF-005, AGF-006 ([every app for programs and agents](../../docs/requirements-agent-friendly.md)) |
| Read first | [Architecture, section 7](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline), [the MCP guide](../../docs/guides/mcp.md#from-a-terminal) |
| Depends on | `platform/core` for the routes; the server's OAuth and HTTP API at run time |
| Today | FR1: `src/installer.ts` settles an installed server's first start, asking where data is kept and which features or taking them from `--features`, `--yes` and `--answers FILE`, kept as `installation.json` beside the data, and `setup <link> --name --email --organization --password-stdin` makes the first administrator and keeps that session as the terminal's sign-in; `setup` alone lists what is left. Device login asks for scopes alone, or for the grant items given as JSON with `--authorization-details`. `src/cli.ts` with `src/main.ts`, run as `pnpm cli`: every HTTP capability offered to the CLI as a command made from the catalog (`drive folder create --name Plans`), with `--help`, `--table`, `--wait` and exit codes by the kind of refusal; `login` with a device code, `logout`, `capabilities`, `call`, `files` with `upload` and `download`, `task`, `events tail`; without a sign-in, a workspace of one's own. Tested against a server of its own (`src/cli.test.ts`) and against the real one (`tests/cli.spec.ts`). The CLI reads the server’s versioned skills and prints structured refusal guidance. It retains the idempotency key when the outcome of a change is unknown. Every change sends an idempotency key; one its person must approve first (`approve_yourself`, AGP-031) prints the request's page and id, waits for the decision at a terminal (`--wait [<seconds>]`, `--no-wait`) and then repeats the same call under the same key, or, run by a script or with `--json`, exits 16 with the key to run it again with once approved; `request wait <id>` waits apart; the same command again under its key after the act ran answers what it answered (#483). `status` and `whoami` say where the terminal is signed in, as whom, and until when its person trusts it, which they may choose on the consent page so that what asks first runs without asking (K1). Declined exits 17, lapsed 18. EN3: `backup`, `backup verify` and `restore` (`src/operations.ts`), run on the server's machine with the deployment's settings and over its data rather than its API, loaded only when asked for; tested in `src/operations.test.ts` ([operations guide](../../docs/guides/operations.md)). |

## Owns

- Signing in from a terminal and keeping the tokens
- The commands, each a call of a capability

## Offers to others

- `pnpm ows <command>` (and `pnpm cli <command>`); `ows` as the package's command

Administrators can use `pnpm cli drive admin file search --query Budget --limit 50 --all` to follow all pages, keeping the filters. Omit `--all` to read one page.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP1.1 | Device login accepts the requested grant items as JSON with `--authorization-details`. | done |
| W9 | Signing in, and commands for the capabilities served over HTTP | done |
| EN3 | `backup`, `backup verify`, `restore` with `--apart`, on the server's machine | done |
| X2 | A command per capability from the catalog, `ows <module> <noun> <verb>`; JSON in and out, exit codes from the standard errors, `--wait`, `events tail`; files up and down; a workspace of one's own (AGT-07). Paging follows when capabilities page with a cursor; `sites` and `mail` commands with their modules | done |
| FR1 | The installer's choices (`src/installer.ts`: first-run data and feature choices in the first ten terminal locales, or `--features`, `--yes`, `--answers FILE`) and `setup <link>`, the first administrator from a terminal | in progress |
| BP41 | Single-machine host lifecycle (`src/host.ts`): `install` (systemd, launchd, Windows helper, ACME vs. local CA), `https` (`init`, `renew`, `export`, `trust`, `enroll`), `license set`, `firewall rules`, and `upgrade --check` (`src/host.test.ts`, OPS-001 to OPS-006) | done |
| BP44 | Online mail archive backup/restore (`--mail-dir` / `WORKSPACE_MAIL_BACKUP_DIR`), checkpointed single-machine `upgrade` (`src/upgrade.ts`) with verified pre-upgrade backup, `upgrade-state.json`, `upgrade status`, `--rollback`, and automatic rollback on failure (`src/upgrade.test.ts`, `src/operations.test.ts`, BKP-001 to BKP-004) | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No implementation of its own: the same capabilities, the same checks
- No dependencies beyond Node's own and `platform/core`, except the operations commands (`src/operations.ts`), which reach the data directly through `platform/database`, `platform/server-core` and `connectors/storage` and are loaded only when asked for
