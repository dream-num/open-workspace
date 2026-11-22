# Command line: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md).

## Shape

`apps/cli/src/cli.ts` holds the commands as one function, `main(argv, terminal, env)`, with everything it reaches outside (fetch, the configuration directory, output, sleeping, the clock) handed in as a `Terminal`; `src/main.ts` hands it Node's. The tests hand it a server of their own.

```sh
pnpm cli <module> <noun> <verb> [<value> …] [--<field> <value> …] [--key <key>] [--table] [--wait] [--help]
pnpm cli login [--server <address>] [--scope "read write administer"]
pnpm cli logout
pnpm cli capabilities
pnpm cli call <capability> [<input as JSON> | -] [--key <idempotency key>]
pnpm cli files [upload <path> [--folder <id>] [--name <name>] | download <id> [--to <path>]]
pnpm cli task <id> [--wait]
pnpm cli events tail [--type <type>] [--interval <seconds>] [--once]
pnpm cli skills [list] | skills get <name> [--json]
```

## How it works

- **Signing in.** `login` reads the authorization server's metadata (`/.well-known/oauth-authorization-server`), registers itself as a public client once per server (RFC 7591), and runs the device flow (RFC 8628): it prints the code and the address, and polls the token endpoint at the interval the server gives, five seconds slower when told to slow down, until the person confirms or declines. There are no personal access tokens ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)).
- **Keeping the tokens.** `$XDG_CONFIG_HOME/open-workspace/cli.json`, or `~/.config/…`, written with mode 600 in a directory of mode 700. An access token that ran out, or is refused with 401, is renewed once with the refresh token, which the server replaces.
- **Calls.** `POST /workspace-api/capabilities/<id>` with the bearer token: the channel is HTTP, and the server checks the grant, the membership, the organization's services and the resource as for any app. `--key` sends `Idempotency-Key`. A refusal prints the code and the server's reason.
- **Commands from the catalog** (X2, AGF-006). Every command that is not one of the few made by hand reads `GET /workspace-api/capabilities` and takes the longest run of its words that names a capability served over HTTP: `drive folder create` is `drive.folder.create`. The words after it fill the input's required fields in the order the schema lists them; `--<field>` fills any field, in kebab or camel case, converted by the field's type (a number, `true` or `false`, `null` where the type allows it, a list by commas or by giving the flag again, JSON for an object), a boolean alone is true and `--no-<field>` false; `--data` or `--input <file|->` give the whole input as JSON, under the flags. A field the schema does not have is refused before anything is sent, with the fields it does have. `--help` prints the description and the fields. A new module's capabilities are commands once its server has them, with nothing to change here.
- **Refusals** (X7, AGF-019). A refusal is printed on standard error as `code: message`, then `hint: …`: the server's hint with the capabilities it names as commands (`hintFor` in the core), or the command line's own where it knows better: a scope the sign-in lacks names the `login --scope` to run, an access that cannot be renewed says to log in. `--json` prints the error as the server sent it, as one JSON line. A generated command that changes something is sent with an idempotency key, `--key`'s or `cli-<uuid>`; one that got no answer says its result is unknown and names the key to run it again with, which answers with the first result if there was one.
- **Skills** (X7, AGF-018, AGT-13). `skills list` and `skills get <name>` call `workspace.skill.list` and `workspace.skill.get`: the skill comes from the server it is run against, so it is written for that server's version, and is printed with its capabilities named as commands. Nothing is kept on the machine, so there is no skill of another version to follow.
- **Output and exit codes.** JSON by default, for programs; `--table` draws a list's plain fields as columns. The exit code says the kind of refusal: 0 done, 1 failed, 2 not understood, 3 not signed in, 4 forbidden, 5 not found, 6 conflict, 7 precondition failed, 8 invalid input, 9 unsupported, 10 not enabled, 11 not configured, 12 unavailable, 13 rate limited, 14 the server's own error, 15 a task that ended failed or cancelled.
- **Tasks.** `--wait` on a capability that runs as a task follows the task it answered with until it ends, as `task <id> --wait` does.
- **Files.** `files upload` adds an upload entry and sends its bytes, as the page does (`POST /workspace-api/files`, then `PUT …/bytes`); `files download` reads the content route and writes the bytes, or an editor's snapshot as JSON.
- **Events.** `events tail` reads `admin.event.list` every few seconds and prints what is new, oldest first, one JSON line each; it needs an administrator until outside subscriptions (X1) give everyone a cursor of their own.
- **A workspace of one's own.** Without a sign-in the commands call the server with no token, which a workspace of one's own answers as its local person; a server with accounts answers 401, which is "not signed in".
- **Logging out** revokes the refresh token (RFC 7009), which ends the grant, and removes the file.

## Open

- Publishing the command line on the public registry, so that `npm install -g` installs it: it runs from a copy of the repository today, and "Connect an AI assistant" shows the published command disabled with that reason.

- Paging, once capabilities answer in pages with a cursor (`--all` to follow them).
- Nested inputs beyond JSON for an object field.
- A `cli` channel of its own. Today the command line is an HTTP client like any program, and capabilities name `http`.
