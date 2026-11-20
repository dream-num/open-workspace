# Calendar

Calendars, events, free and busy, invitations.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-07, COM-08 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Calendar, measured](../../docs/ui/calendar.md) |
| Depends on | `platform/*`, `modules/authorization` |
| Today | Nothing. |

## Owns

- The calendar contract and a first provider

## Offers to others

- `calendar.*` capabilities and events for flows

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | Queries, creating and changing events, time zones and repetition, free and busy | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An invitation gives no access to a file it links
- Read-only, free and busy only, and details visible are three different answers
