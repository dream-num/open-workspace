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

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## T5: Office work

The Exchange and headless document tools use separate queues and retain the original caller. A replacement worker reclaims an expired lease. Headless SDK writes retain the original mutation batch, submission identity and result; snapshot changes and their recovery receipt share a transaction.
