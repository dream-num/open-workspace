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

## How it works

- **Signing in.** `login` reads the authorization server's metadata (`/.well-known/oauth-authorization-server`), registers itself as a public client once per server (RFC 7591), and runs the device flow (RFC 8628): it prints the code and the address, and polls the token endpoint at the interval the server gives, five seconds slower when told to slow down, until the person confirms or declines. There are no personal access tokens ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)).
- **Keeping the tokens.** `$XDG_CONFIG_HOME/open-workspace/cli.json`, or `~/.config/…`, written with mode 600 in a directory of mode 700. An access token that ran out, or is refused with 401, is renewed once with the refresh token, which the server replaces.
- **Calls.** `POST /workspace-api/capabilities/<id>` with the bearer token: the channel is HTTP, and the server checks the grant, the membership, the organization's services and the resource as for any app. `--key` sends `Idempotency-Key`; a change (a capability of kind `command`, by its command or by `call`, and `sites publish`) gets a key of its own when none is given. A refusal prints the code and the server's reason.
- **Commands from the catalog** (X2, AGF-006). Every command that is not one of the few made by hand reads `GET /workspace-api/capabilities` and takes the longest run of its words that names a capability served over HTTP: `drive folder create` is `drive.folder.create`. The words after it fill the input's required fields in the order the schema lists them; `--<field>` fills any field, in kebab or camel case, converted by the field's type (a number, `true` or `false`, `null` where the type allows it, a list by commas or by giving the flag again, JSON for an object), a boolean alone is true and `--no-<field>` false; `--data` or `--input <file|->` give the whole input as JSON, under the flags. A field the schema does not have is refused before anything is sent, with the fields it does have. `--help` prints the description and the fields. A new module's capabilities are commands once its server has them, with nothing to change here.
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

## Open

- Paging, once capabilities answer in pages with a cursor (`--all` to follow them).
- Nested inputs beyond JSON for an object field.
- A `cli` channel of its own. Today the command line is an HTTP client like any program, and capabilities name `http`.
