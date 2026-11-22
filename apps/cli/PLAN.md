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

1. The catalog read for every command: a capability served over HTTP is `<module> <noun> <verb>`, its plain values filling the required fields in order and its flags read by its input schema (strings, numbers, true or false, null, lists, JSON for objects; `--no-<flag>`; `--data` and `--input` for the whole input); `--help` from the description and the schema — done
2. JSON out by default, `--table` for people; exit codes by the kind of refusal; `--wait` for capabilities that run as tasks — done
3. `files upload` and `files download` over the routes the page uses; `events tail`, reading the organization's events until subscriptions (X1) carry them — done
4. A workspace of one's own: without a sign-in the commands call the server as the local person, and a server with accounts answers "not signed in" — done
5. `sites push`, `sites publish` and `mail send` come with their modules (S1, E2): they are the generated commands until a terminal needs more than one call

Proves: AGT-07; AGT-06's command once a capability runs as a task. `src/cli.test.ts` against a server of its own, `tests/cli.spec.ts` against the real one.

## X7: Agents with a shell (done)

Needs: X2, and the skills and refusal fields of `protocols/mcp` and `platform/core`.

1. `skills list` and `skills get <name>` from the server — done
2. Refusals as `code: message` with a hint in the command line's terms, `--json` — done
3. A key on every change; a change that got no answer said to be unknown, with its key — done

Proves: AGT-13 (`tests/cli.spec.ts` with the real server; `src/cli.test.ts`), AGT-15's command line (`src/cli.test.ts`).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
