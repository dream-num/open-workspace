# HTTP adapter: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W2: Routes from definitions

Needs: W2 of `platform/server-core`.

1. Generate routes and the OpenAPI document from the registry
2. Keep today's addresses answering through the same definitions

Proves: Every existing route test; the OpenAPI document validated.

## X3: The published description (done)

Needs: W2, X4.

1. Refusals on the wire with their detail, hint and retry advice, and Retry-After — done
2. Each capability's operation by its id, with its refusals and examples (`describe.ts`) — done
3. The release's description and events (`scripts/describe.mjs`), attached by the release workflow with the client — done

Proves: AGT-09 with the client generated from the description (`apps/api/src/client.test.ts`); every operation described with its refusals and examples that fit its schema (the same file); `src/http.test.ts`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
