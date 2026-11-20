# Worker process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`apps/worker`: consumers of the outbox and of the task queue, with limits per kind of task.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Reads tasks and events from the database: no queue service is needed in the light tier.
```

## How it works

- A task has a timeout, can be cancelled, and checks permission again when it resumes.

## Open

- When the database as a queue stops being enough
