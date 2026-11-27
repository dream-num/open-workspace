# Worker process: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W7: Delivery

Needs: W7 of `platform/server-core`.

1. Deliver the outbox with retries; the first long tasks: export and covers

Proves: AT-21.

## T5: Queued Office work and standalone worker recovery

The Exchange and headless document tools use separate queues and retain the original caller. A replacement worker reclaims an expired lease. Headless SDK writes retain the original mutation batch, submission identity and result; snapshot changes and their recovery receipt share a transaction.

The worker-only process keeps polling while previous leases expire. On both supported databases the [restart test](../api/src/office-worker-restart.test.ts) kills an Office export worker, starts another worker, then downloads the completed XLSX from the original task.

## X1: Outside deliveries

Needs: X1 of `platform/server-core`.

1. Deliveries to outside subscriptions and callbacks on `events.outside`: done in `platform/server-core/src/subscriptions/service.ts`; a deployment that runs the worker apart runs them there too, with nothing to set

Proves: AGT-03, AGT-04, AGT-06's callback.

## N5: Roles as processes

1. `--roles worker` from the one package; a clean stop that gives back what it holds: done in `platform/server-core/src/worker.ts` and `tasks/queue.ts`

Proves: CL-10 in `../api/src/worker-roles.test.ts` (a worker killed with a conversion and a document task; another does both once) and the hand-back in `platform/server-core/src/tasks/queue.test.ts`.

## BR6: Kept connections

- [x] Start the kept connections with the worker; stop them first on a clean stop and when the machine is removed.
- [x] BAT-11: two servers on one PostgreSQL; the one holding Discord's connection stops, the other takes it over, resumes the session, and every mention is handed over once (`../api/src/chat-platform-discord.test.ts`).

## AP8.2 Chat platform installations

- [x] The standalone worker test starts with deliveries in two organizations and checks that the default and an organization override expire different rows.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
