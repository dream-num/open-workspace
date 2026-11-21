# Command line: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md).

## Shape

`apps/cli/src/cli.ts` holds the commands as one function, `main(argv, terminal, env)`, with everything it reaches outside (fetch, the configuration directory, output, sleeping, the clock) handed in as a `Terminal`; `src/main.ts` hands it Node's. The tests hand it a server of their own.

```sh
pnpm cli login [--server <address>] [--scope "read write administer"]
pnpm cli logout
pnpm cli capabilities
pnpm cli call <capability> [<input as JSON> | -] [--key <idempotency key>]
pnpm cli files
pnpm cli task <id> [--wait]
```

## How it works

- **Signing in.** `login` reads the authorization server's metadata (`/.well-known/oauth-authorization-server`), registers itself as a public client once per server (RFC 7591), and runs the device flow (RFC 8628): it prints the code and the address, and polls the token endpoint at the interval the server gives, five seconds slower when told to slow down, until the person confirms or declines. There are no personal access tokens ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)).
- **Keeping the tokens.** `$XDG_CONFIG_HOME/open-workspace/cli.json`, or `~/.config/…`, written with mode 600 in a directory of mode 700. An access token that ran out, or is refused with 401, is renewed once with the refresh token, which the server replaces.
- **Calls.** `POST /workspace-api/capabilities/<id>` with the bearer token: the channel is HTTP, and the server checks the grant, the membership, the organization's services and the resource as for any app. `--key` sends `Idempotency-Key`. A refusal prints the code and the server's reason and exits with 1.
- **Logging out** revokes the refresh token (RFC 7009), which ends the grant, and removes the file.

## Open

- Commands generated from the catalog's input schemas (`workspace drive.file.list --folder <id>`), instead of JSON input. The catalog has what they need; the shape of flags for nested inputs is not settled.
- A `cli` channel of its own. Today the command line is an HTTP client like any program, and capabilities name `http`.
