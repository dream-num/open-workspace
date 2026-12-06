---
name: ops-queues-and-workers
description: Diagnosing and remediating background task queue backlogs, stalled workers, failed tasks, and outbox dispatch lag. Required privilege is admin.tasks.manage. Read when queue depth rises, tasks fail repeatedly, or outbox lag grows.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Operations runbook: Queues and workers

Open Workspace {{version}}. Use this operations runbook when task queues back up, failed or retrying tasks spike, or outbox event dispatch lags behind. **Required privilege:** `admin.tasks.manage`.

## Rules

1. **Never ask for a secret, and never repeat one.** Never ask for Redis passwords or database connection strings in chat.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Retrying or cancelling queued tasks changes background execution state; always propose via `ask_for_plan` with an effect preview and execute only after human confirmation.
3. **Say what you could not verify.** Name any worker container logs, OS CPU/memory limits, or external Redis metrics not visible through the API.
4. **Run read-only diagnostics without asking.** Inspect queues, failed tasks, and monitoring health before taking action.

## Check first

- `capability:admin.incident.list` and `capability:admin.incident.get`: inspect open queue/worker incidents.
- `capability:admin.incident.diagnose`: run read-only queue and outbox diagnostics.
- `capability:admin.queue.list`: inspect per-queue depth, concurrency, and breaker states.
- `capability:admin.task.list`: list failed, retrying, or long-running tasks.
- `capability:admin.monitoring.health.get`: verify worker state (`running`, `disabled`, `held`), database ping, and outbox lag seconds.

**Likely root causes:** worker process stopped or held; downstream breaker opened after upstream errors; poison tasks exhausting retry budgets; database pool saturation.

## Steps

1. Run read-only checks (`capability:admin.incident.diagnose`, `capability:admin.queue.list`, `capability:admin.task.list`) without asking.
2. Acknowledge the incident with `capability:admin.incident.acknowledge`.
3. Propose a remediation plan via `ask_for_plan` showing the effect preview (retrying recoverable tasks via `capability:admin.task.retry` or cancelling stuck poison jobs via `capability:admin.task.cancel`).
4. After human confirmation, execute `capability:admin.incident.remediate` (`confirmed: true`, `stepId: "queues.retry-stalled"`) and apply confirmed retries/cancellations.
5. Once queue depth drains and outbox lag recovers, resolve via `capability:admin.incident.resolve`.

## Outside the workspace

Starting or scaling worker containers (`apps/worker`), restarting Redis, and inspecting host CPU/memory saturation occur in your host or container orchestrator.

## Verify

- Call `capability:admin.queue.list` and `capability:admin.monitoring.health.get` to confirm failed/retrying counts drop and outbox lag is below 10 seconds.
- Call `capability:admin.patrol.run` to verify `patrol.queues` reports `ok`.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Queue stays backed up after retries | Worker process may be crashed or held, or downstream breaker is still open. Fallback: inspect worker health, restart the worker process, and check database pool exhaustion. |
| Emergency Stop active (`conflict`) | Remediation is blocked until Emergency Stop is lifted (`capability:admin.emergencystop.get`). |

## Undo

- Cancelled idempotent tasks can be re-triggered by their owning workflow or retried through `capability:admin.task.retry` after confirming with the administrator.
