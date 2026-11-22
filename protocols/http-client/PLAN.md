# TypeScript client: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## X3: The client from the description (done)

Needs: W2 of `protocols/http`, and the description's operations named by capability (X3 there).

1. The client: calls, a key per command across its attempts, retries, refusals with what to do — done (`src/client.test.ts`)
2. The generator, and a module from a description that compiles with a program using it — done (`src/generate.test.ts`)
3. The package for the registry from the release's description, and the release workflow that attaches it — done (`build.ts`, `.github/workflows/release.yml`)

Proves: AGT-09 and AGT-16 through the generated client against the workspace server, and that the client generated from the server's whole description compiles (`apps/api/src/client.test.ts`).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
