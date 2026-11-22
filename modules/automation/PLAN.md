# Automation: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W7: One automation

Needs: W7 of `platform/server-core`.

1. A starter from an event and one action step, both from the registry, run in the worker. Done: `server/engine.ts`, tested in `apps/api/src/server.test.ts` and `tests/work.spec.ts`

Proves: AT-33, AT-34.

## F1: Flows as files

Needs: W5, W7, W14.

1. The document types and the capability and event schemas in `contracts/`. Done: `contracts/index.ts`
2. File revisions, the migration on both databases, and validation against the DSL subset and the registry. Done: `server/repository.ts`, migration 70, `server/verify.ts`, `registry.check` in server-core
3. The builder: the flowchart drawn from the definition, steps with forms from input schemas, chips for variables. Done: `contracts/tree.ts`, `client/Chart.tsx`, `client/StepPanel.tsx`, `client/Editor.tsx`
4. Runs and their history: test runs, resume, failing and pausing, Activity, Admin. Done: `server/runner.ts`, `client/Run.tsx`, `client/Home.tsx`, `client/AdminFlows.tsx`

Proves: FAT-01, FAT-03 to FAT-06, FAT-08, FAT-11, FAT-12 (`apps/api/src/flows.test.ts`, `tests/flows.spec.ts`).

## F2: Words and AI

Needs: F1.

1. A model drafts a definition from the capabilities the person can see; the person confirms. Done: `automation.flow.draft` in `server/ai.ts`
2. AI steps with a declared output. Done: `automation.ai.*` in `server/ai.ts`
3. Templates. Done: `server/templates.ts`

Proves: FAT-02, FAT-07, FAT-09, FAT-10 (`apps/api/src/flows-ai.test.ts`, `tests/flows.spec.ts`).

## F3: Durable

Needs: F1.

1. Step state kept; waiting for approval or time; resume with a new permission check; organization flows

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
