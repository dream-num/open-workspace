# Calendar: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface CalendarProvider { supports: { write: boolean; freeBusy: boolean }; events(context, range): Promise<CalendarEvent[]>; freeBusy(context, people, range): Promise<Busy[]> }
// The first provider is the workspace's own store (decision 0029); CalDAV, Google and Microsoft come later.

// In the core, filled by the `todos` module: planned blocks count as busy without the calendar reading to-dos' tables.
interface BusySource { busy(context, people, range): Promise<Busy[]> }
```

The to-dos' shape is the `todos` module's, sketched here until L2 makes its place:

```ts
interface Todo {
  id: string; list: { id: string }; owner: { id: string };
  title: string; notes?: string;
  state: "pending" | "open" | "done";
  due?: { date: string; time?: string; zone?: string };    // a date in the owner's zone, or a time with its zone (CAL-024)
  planned?: { start: string; end: string; zone: string };  // the block in the calendar; never moves `due`
  repeat?: { rrule: string; from: string };                // the next occurrence is made when this one is done (CAL-005)
  parent?: { id: string };                                 // a step of another to-do, one level deep (CAL-006)
  related: { id: string }[];                               // people added with @, through the shared picker (CAL-007)
  source?: { ref: ResourceRef; anchor?: { actionItem?: string; segment?: string; at?: number } };   // minutes and the action item
  createdBy: { kind: "person" | "agent" | "app"; id: string; onBehalfOf?: string };
  busy: boolean; completedAt?: string;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `calendars`, `calendar_events`: the workspace's own store, the first provider
- `calendar_connections`: outside providers, later
- The `todos` module's `todo_lists` and `todos`, its own

## How it works

- Read-only, free and busy only, and details visible are three different answers.
- The top of Open Calendar switches between Calendar and Tasks; both pages share the header, and the choice is remembered (CAL-001).
- A to-do with a due date is drawn as a Due mark, in the day's all-day row without a time and at its time in the grid with one, taking no height and no busy time; one with a planned time as a block apart from events. Dragging or stretching the block calls `todos.item.schedule`; dragging the Due mark calls `todos.item.update` with the due date; "Remove from calendar" calls `todos.item.unschedule` (CAL-020 to CAL-022).
- Changes reach every open view through the live channel (K2) as `todos.item.*` events; done is struck through and kept unless hidden (CAL-030).

## Interface

Follows Google Calendar: the week grid, the small month on the left, the event dialog; its Tasks view and the task chips in the grid for the to-dos.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Repetition rules and time zones supported in the first version
- How a planned time goes out over CalDAV: the scheduling extension of VTODO or a derived VEVENT, by the clients in use
