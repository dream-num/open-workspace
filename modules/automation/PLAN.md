# Automation: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W7: One automation

Needs: W7 of `platform/server-core`.

1. A starter from an event and one action step, both from the registry, run in the worker. Done: `server/engine.ts`, tested in `apps/api/src/server.test.ts` and `tests/work.spec.ts`

Proves: AT-33, AT-34.

## F1: Flows as files

Needs: W5, W7, W14.

1. The document types and the capability and event schemas in `contracts/`. File revisions, the document runner, capability checks and the new tables on both databases are implemented. The verifier checks the pinned DSL 1.0.0 schema. Migration 71 preserves W7 flows and pending deliveries on SQLite and PostgreSQL.
2. The editor draws the stored definition, inserts steps at a chosen position and builds each form from the function schema.
3. My flows, Activity, the panel and Admin use the same server operations as HTTP and MCP. The browser acceptance scenarios are in `tests/flows.spec.ts`.

## F2: Words and AI

Needs: F1.

1. A model drafts a definition from the capabilities the person can see; the person confirms
2. AI steps with a declared output

## F3: Durable

Needs: F1.

1. Step state kept; waiting for approval or time; resume with a new permission check; organization flows

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
