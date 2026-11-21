# Command line: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W9: First commands (done)

Needs: K1 in `modules/identity`.

1. Sign in with a device code; log out — done
2. List files; call any capability served over HTTP, with an idempotency key; follow a task — done
3. Tests against a server of its own, and against the real server with a person confirming the code (`tests/cli.spec.ts`) — done

Proves: signing in without a pasted token, and AT-13's refusal once the access is taken back (logout revokes the grant).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
