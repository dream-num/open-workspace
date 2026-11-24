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

## G4: Schedules in a named time zone

Needs: F1, G1, G2.

1. The settings of a schedule and its plan in `contracts/`; the checks of a cron starter in the verifier. Done
2. Turning on fixes the schedule; one waiting task per flow starts one run per planned occurrence; missed occurrences by policy; new time zone rules worked out again at start. Done in `server/schedule.ts`, on both databases (migration 166)
3. `automation.schedule.preview` and the schedule in a flow's view, over HTTP, MCP and the command line. Done
4. The page shows a schedule as the starter. Done; the form that edits it is open in the design

Proves: GAT-15 and GAT-16 for automation, GAT-17 for a schedule's calendar version, GAT-18 for schedules.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
