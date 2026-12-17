# Command line: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md).

## Shape

`apps/cli/src/cli.ts` holds the commands as one function, `main(argv, terminal, env)`, with everything it reaches outside (fetch, the configuration directory, output, sleeping, the clock) handed in as a `Terminal`; `src/main.ts` hands it Node's. The tests hand it a server of their own.

```sh
pnpm cli <module> <noun> <verb> [<value> …] [--<field> <value> …] [--key <key>] [--table] [--wait [<seconds>] | --no-wait] [--help]
pnpm cli login [--server <address>] [--scope "read write administer"]
pnpm cli logout
pnpm cli status | whoami [--json]
pnpm cli capabilities
pnpm cli call <capability> [<input as JSON> | -] [--key <idempotency key>] [--wait [<seconds>] | --no-wait]
pnpm cli files [upload <path> [--folder <id>] [--name <name>] | download <id> [--to <path>]]
pnpm cli task <id> [--wait]
pnpm cli request wait <id> [--wait <seconds>]
pnpm cli events tail [--type <type>] [--interval <seconds>] [--once]
```

## Agent clients

Run `ows agent` for the four tool definitions shared with the [MCP agent profile](../../protocols/mcp/DESIGN.md#on-demand-agent-profile). Pass an input object as JSON or use `-` for standard input. Use a stable idempotency key on retried changes. Only the external client chooses the next call.

```sh
ows agent read_workspace_context '{"source":"skills","limit":5}'
ows agent read_workspace_context '{"source":"skill/core"}'
ows agent find_workspace_tools '{"query":"drive_file_list"}'
ows agent describe_workspace_tool '{"name":"drive_file_list"}'
ows agent call_workspace_tool '{"name":"drive_file_list","input":{},"page":{"limit":5}}'
```

## How it works

- **Signing in.** `login` reads the authorization server's metadata (`/.well-known/oauth-authorization-server`), registers itself as a public client once per server (RFC 7591), and runs the device flow (RFC 8628): it prints the code and the address, and polls the token endpoint at the interval the server gives, five seconds slower when told to slow down, until the person confirms or declines. There are no personal access tokens ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)).
- **Keeping the tokens.** `$XDG_CONFIG_HOME/open-workspace/cli.json`, or `~/.config/…`, written with mode 600 in a directory of mode 700. An access token that ran out, or is refused with 401, is renewed once with the refresh token, which the server replaces.
- **Calls.** `POST /workspace-api/capabilities/<id>` with the bearer token: the channel is HTTP, and the server checks the grant, the membership, the organization's services and the resource as for any app. `--key` sends `Idempotency-Key`; a change (a capability of kind `command`, by its command or by `call`, and `sites publish`) gets a key of its own when none is given. A refusal prints the code and the server's reason.
- **Commands from the catalog** (X2, AGF-006). Every command that is not one of the few made by hand reads `GET /workspace-api/capabilities` for its namespace and takes the longest run of its words that names an HTTP capability such as `drive.folder.create`. Listings and suggestions show only entries offered on the CLI. For a known HTTP capability excluded from the CLI, help explains the exclusion and an explicit invocation gets the server’s channel refusal (exit 9). The words after it fill the input's required fields in the order the schema lists them; `--<field>` fills any field, in kebab or camel case, converted by the field's type (a number, `true` or `false`, `null` where the type allows it, a list by commas or by giving the flag again, JSON for an object), a boolean alone is true and `--no-<field>` false; `--data` or `--input <file|->` give the whole input as JSON, under the flags. A field the schema does not have is refused before anything is sent, with the fields it does have. `--help` prints the description and the fields. A new module's capabilities are commands once its server has them, with nothing to change here.
- **Output and exit codes.** JSON by default, for programs; `--table` draws a list's plain fields as columns. The exit code says the kind of refusal: 0 done, 1 failed, 2 not understood, 3 not signed in, 4 forbidden, 5 not found, 6 conflict, 7 precondition failed, 8 invalid input, 9 unsupported, 10 not enabled, 11 not configured, 12 unavailable, 13 rate limited, 14 the server's own error, 15 a task that ended failed or cancelled, 16 waits for the person's approval, 17 declined or taken back, 18 lapsed.
- **Tasks.** `--wait` on a capability that runs as a task follows the task it answered with until it ends, as `task <id> --wait` does.
- **Acts the person approves first** (AGP-031, AGP-034, [requirements-agent-permissions.md](../../docs/requirements-agent-permissions.md#13-how-the-packages-were-brought-together)). The command line signs in as an app acting for its person, so an act that cannot be undone or leaves the workspace is refused with `approve_yourself` and a request until the person decides it on the page. The command says so in plain words with the request's page, made absolute on the server, and its id. With a person at the terminal (standard input and standard error are a TTY) and without `--json`, it waits: it reads `workspace.request.get` after 1, 2, 4 and 8 seconds and then every 15, until the request is decided, its life ends, or the seconds of `--wait <seconds>` pass, and once approved sends the same call again under the same key, which the server runs once. Without a person, with `--json` or with `--no-wait` it ends at once with exit code 16 and says how to go on; `--wait` makes it wait there too. Declined or taken back ends with 17, lapsed with 18, a wait that ran out with 16.
- **A trusted terminal** ([requirements-agent-permissions.md](../../docs/requirements-agent-permissions.md#11-the-owners-answers), section 11, item 23). When the person confirms the sign-in they may trust this terminal for 1 hour to 7 days, within the organization's longest. Until then the server takes a rule that says ask first as the person's own asking for the command line's calls, so nothing waits for a decision; what is forbidden stays forbidden. `login` says the page offers it and, once trusted, until when. `status` (or `whoami`) reads `identity.connection.get`: the person, the organization, the app, the scopes and `trustedUntil`, read on the server each time, so stopping the trust in My agents shows at once. A repeat of a confirmed act under its key answers what the act answered (#483).
- **Going on later.** One way, so that a script has one thing to do: the refusal names the key (`detail.idempotencyKey` in `--json`), and the person, once they approved, runs the same command again with `--key <key>`. `request wait <id>` waits for the decision on its own, prints the request and exits by how it ended. The same command under another key is another operation and asks again.
- **Files.** `files upload` adds an upload entry and sends its bytes, as the page does (`POST /workspace-api/files`, then `PUT …/bytes`); `files download` reads the content route and writes the bytes, or an editor's snapshot as JSON.
- **Events.** `events tail` reads `admin.event.list` every few seconds and prints what is new, oldest first, one JSON line each; it needs an administrator until outside subscriptions (X1) give everyone a cursor of their own.
- **A workspace of one's own.** Without a sign-in the commands call the server with no token, which a workspace of one's own answers as its local person; a server with accounts answers 401, which is "not signed in".
- **Backing up and restoring** (EN3, `src/operations.ts`, [decision 0045](../../docs/decisions/0045-restore-keeps-revocations.md)). `backup`, `backup verify` and `restore` do not call the server: they read the deployment's settings from the environment, as the server does, and reach its database, data directory, object store and journal directly, the backup while the server runs and the restore into an empty place before it starts. `main` imports them only for those commands, so the others start without the databases' drivers. A key the customer holds is read from a file (`--key-file`), never from an argument.
- **Logging out** revokes the refresh token (RFC 7009), which ends the grant, and removes the file.

## The installer's choices and the set-up from a terminal (FR1)

SET-001 and SET-004 of [the first run](../../docs/requirements-first-run.md), on N0's one-machine start (`apps/server`).

The first-start questions, feature descriptions, selection errors and confirmation follow the terminal's message language. The packaged command checks `LC_ALL`, `LC_MESSAGES` and `LANG` in that order, then uses the system locale. The terminal has messages for English (US), Simplified Chinese, Traditional Chinese (Taiwan), Japanese, Korean, German, French, Spanish (Spain), Brazilian Portuguese and Arabic (Saudi Arabia). The source installer and the installed command read the same feature names and descriptions from the owning module. An unrecognized locale or missing field uses English. The eight added terminal translations await linguistic review. The workspace interface keeps its independent language declarations. Flags, answer files and saved selections always use the same feature IDs.

**Choices** (`src/installer.ts`). `openworkspace start` on a data directory it has not set up asks two things in the terminal, then starts: where data is kept (`~/.open-workspace` proposed), and which features, as `pnpm install` asks in a checkout (scripts/features.mjs): the core ones listed and fixed, every other built one chosen to begin with, planned ones not offered, a feature that needs another bringing it along. The same choices are flags and a file, and then nothing is asked: `--data`, `--features drive,office` (the core added), `--yes` for what the list proposes, and `--answers FILE`:

```json
{ "data": "/srv/workspace", "features": ["drive", "office", "copilot", "mail"], "settings": { "workspace.mcpAdministration": true } }
```

`settings` become the deployment file beside the data (`deployment.json`), with any setting the server knows. Each later foreground or service start in that data directory reads the saved file unless the operator supplies `WORKSPACE_CONFIG_FILE`. What was chosen is kept in `installation.json` in the data directory, and a later start asks nothing. Without a terminal and without flags or a file, every built feature is installed, as `pnpm install` does in CI. The server then runs with accounts of the workspace's own (`WORKSPACE_AUTH=accounts`) at `http://localhost:<port>`, where passkeys work, or at the network address `HOST` names, this machine's first one on its network when `HOST` is every address (`WORKSPACE_URL`), each only where the environment does not set it, and loads the modules of the chosen features (`WORKSPACE_MODULES`, from `featureOf` and `featureCatalog`, which scripts/modules.mjs writes beside the server's list). Its last lines are the address and the link that opens the set-up pages once (identity's "The first administrator from the set-up link").

**The set-up from a terminal.** `openworkspace setup <link> --name <name> --email <address> --organization <name> [--password-stdin]` opens the link (`setupRoutes.begin`) and makes the administrator (`identity.setup.administrator`), as the first page does. The terminal then keeps that session, its cookie and the page's origin, in `cli.json` as its sign-in, readable by its owner alone, so that every step's capability runs as the administrator from the same terminal: `openworkspace models setup connect --preset openai --key-stdin`, `models setup main`, `models setup confirm --features copilot.assistant`. `openworkspace setup` alone prints the steps of `admin.setup.get` with their states. `login` replaces it with an app's sign-in, `logout` removes it. A script does the whole set-up this way with no page opened (SUT-11).

## Open

- **The recommended set** of the installer's list is every built feature, as `pnpm install` proposes in a checkout: `module.json` has no field that marks a feature as recommended, and adding one to every module is outside FR1. A module that should be left out unless chosen would say so there (FR1).
- **N0's installation console.** `openworkspace start` now starts with accounts of the workspace's own; the console link that signs in a local administrator without an account is started only with `WORKSPACE_AUTH=local` (and `--login-link`). Whether it is removed, with `apps/api/src/installation.ts` and its tests, is the owner's to say (FR1).
- General paging beyond `drive admin file search --all`. Only this search uses the last file id as the documented continuation for this command.
- Nested inputs beyond JSON for an object field.
