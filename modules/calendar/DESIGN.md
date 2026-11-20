# Calendar: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface CalendarProvider { supports: { write: boolean; freeBusy: boolean }; events(context, range): Promise<CalendarEvent[]>; freeBusy(context, people, range): Promise<Busy[]> }
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `calendar_connections`

## How it works

- Read-only, free and busy only, and details visible are three different answers.

## Interface

Follows Google Calendar: the week grid, the small month on the left, the event dialog.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Repetition rules and time zones supported in the first version
