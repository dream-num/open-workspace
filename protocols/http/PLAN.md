# HTTP adapter: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W2: Routes from definitions

Needs: W2 of `platform/server-core`.

1. Generate routes and the OpenAPI document from the registry
2. Keep today's addresses answering through the same definitions

Proves: Every existing route test; the OpenAPI document validated.

## X3: OpenAPI and generated client

Needs: W2 of `protocols/http`.

1. Describe capability results, refusals, retry headers, request examples and pagination in the running OpenAPI document.
2. Export the document as a release asset and generate the TypeScript client from it.

Proves: The document and the running HTTP adapter agree. A client can follow a page and repeat a command with the same idempotency key for one effect.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
