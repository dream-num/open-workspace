# Command line: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W9: First commands (done)

Needs: K1 in `modules/identity`.

1. Sign in with a device code; log out — done
2. List files; call any capability served over HTTP, with an idempotency key; follow a task — done
3. Tests against a server of its own, and against the real server with a person confirming the code (`tests/cli.spec.ts`) — done

Proves: signing in without a pasted token, and AT-13's refusal once the access is taken back (logout revokes the grant).

## X2: A command per capability (done)

Needs: W9.

1. The catalog read for every command: an HTTP capability offered to the CLI is `<module> <noun> <verb>`, its plain values filling the required fields in order and its flags read by its input schema (strings, numbers, true or false, null, lists, JSON for objects; `--no-<flag>`; `--data` and `--input` for the whole input); `--help` from the description and the schema — done
2. Follow the last file id with `drive admin file search --all`. JSON out by default, `--table` for people; exit codes by the kind of refusal; `--wait` for capabilities that run as tasks — done
3. `files upload` and `files download` over the routes the page uses; `events tail`, reading the organization's events until subscriptions (X1) carry them — done
4. A workspace of one's own: without a sign-in the commands call the server as the local person, and a server with accounts answers "not signed in" — done
5. `sites push`, `sites publish` and `mail send` come with their modules (S1, E2): they are the generated commands until a terminal needs more than one call

Proves: AGT-07; AGT-06's command once a capability runs as a task. `src/cli.test.ts` against a server of its own, `tests/cli.spec.ts` against the real one.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## X7 agent access

The CLI reads the server’s versioned skills and prints structured refusal guidance. It retains the idempotency key when the outcome of a change is unknown. See [the MCP guide](../../docs/guides/mcp.md#connect-a-client).

## AP1.1: Grants bound to acts and resources (done)

For device login, the CLI accepts scopes alone or specific grant items with `--authorization-details`. The browser shows the choices and the organization before approval.
