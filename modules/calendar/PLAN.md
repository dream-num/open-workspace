# Calendar: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## L1: The calendar on its own store

Needs: W5, W7, G4.

1. Calendars and events in the workspace database, in both of its forms, behind the calendar contract. Done: `server/repository.ts`, migration 60
2. The grid following Google Calendar: day, week and month, the small month, the event dialog. Done, with the schedule view, the event card and More options
3. Creating and changing events, free and busy, details visible apart from busy. Done: repeating events by local intent, guests with free and busy, sharing at Google Calendar's four levels through the authorization service
4. The `calendar.*` capabilities and events, over HTTP, MCP, the command line and flows. Done: 27 capabilities, 10 events; iCalendar in and out; business calendars, kept in Admin › Apps › Business calendars; the zone rules applied at start

Proves: AT-36, GAT-14 to GAT-17, in `server/index.test.ts`, `apps/api/src/calendar.test.ts` and `tests/calendar.spec.ts`; GAT-13 and GAT-18 with `platform/intl`.

## L2: To-dos in the calendar

Needs: L1, K2, and the `todos` module's place made in the same package.

1. The port for busy time in the core, in a commit of its own
2. The Calendar and Tasks switch at the top
3. Due marks and planned blocks drawn from `todos.item.list`; dragging a block, moving a Due mark, removing from the calendar
4. Live updates from `todos.item.*` events

Proves: LAT-01 with a to-do made by hand, LAT-03 to LAT-06, LAT-12 to LAT-16.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
