# Worker process: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W7: Delivery

Needs: W7 of `platform/server-core`.

1. Deliver the outbox with retries; the first long tasks: export and covers

Proves: AT-21.

## X1: Outside deliveries

Needs: X1 of `platform/server-core`.

1. Deliveries to outside subscriptions and callbacks on `events.outside`: done in `platform/server-core/src/subscriptions/service.ts`; a deployment that runs the worker apart runs them there too, with nothing to set

Proves: AGT-03, AGT-04, AGT-06's callback.

## T5: Heavy work off the request (done)

1. The document tools on the `documents` queue and the board's conversion on `exchange`, both waited for by their requests: done, in `modules/office/server`
2. Covers in the optional service `services/covers`, which the worker does not run: done

Proves: `apps/api/src/office-tools.test.ts`, `apps/api/src/covers.test.ts`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
