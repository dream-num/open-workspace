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
2. Generate the [TypeScript client](../../packages/client/README.md) and pack it with the account-enabled release composition's document. The CI artifact contains both the tarball and the standalone OpenAPI JSON.
3. Attach the artifact to the project release and publish its package once the owner has the public npm scope. This release step is pending.

AGT-09 passes in [the packed consumer test](../../scripts/__tests__/client-consumer.spec.ts) through HTTP on SQLite and PostgreSQL. It compares the tested operations with the running adapter, follows two pages and repeats a command with the same key for one effect and the same answer.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP2.1 Task credentials

- [x] Resolve the task bearer at the capability route. Verify an in-reach read, an out-of-reach refusal and the task ID in the audit on both databases.
