# 0029 Calendar and to-dos: in the workspace's own database, to-dos as a module of their own, a due date and a planned time kept apart, action items confirmed by their owner

Date: 2026-11-21. Status: accepted, by the owner's draft and answers of that day; the names in code are proposed.

## Context

The owner asked for a Tasks view in Open Calendar beside the calendar, to-dos made by people and agents with a source, a due date and a planned time, action items from minutes waiting to be confirmed, and agents that later take the to-dos over ([requirements-calendar-todos.md](../requirements-calendar-todos.md)). Until now the calendar was planned as a contract with a provider connecting to what a customer already has (COM-07, P1), with nothing built. What was not settled:

- where calendars and to-dos are kept: the workspace's own database, or an outside calendar server reached through CalDAV, Google or Microsoft;
- whether to-dos belong to the calendar module or to a module of their own, and what they are called in code, since "task" already names the platform's background work (`workspace.task.*`, [decision 0021](0021-tasks-events-and-audit.md)) and an agent's work (CHAT-100);
- whether a planned time is a field of the to-do or a calendar event linked to it;
- who an action item goes to when the minutes name nobody;
- how far agents may go.

## Decision

1. **The workspace's own database first.** Calendars, events and to-dos are rows in the workspace database, every row with its workspace, like Drive's. The calendar contract keeps its providers (COM-08): the workspace's own store is the first, and CalDAV (events and VTODO), ICS subscriptions and connections to Google's and Microsoft's calendars come later as further providers that declare what they can do.
2. **To-dos are a module of their own, `todos`.** Others than the calendar make and show them: Meet's minutes, Chat, Copilot, flows, later Mail and the side panel of the editors, as Google Tasks is reached from Gmail, Docs and Chat. The module is called `todos` and its capabilities `todos.item.*` and `todos.list.*`, so that a to-do is never confused with a platform task or an agent's task; the interface calls it **Tasks**, and each language's message catalog translates that name. Open Calendar's switch moves between the calendar's page and the to-dos' page under one header; the calendar draws to-dos from the `todos` capabilities, never from its tables, and counts planned blocks in free and busy through a port in the core that the `todos` module fills.
3. **A due date and a planned time are two fields of one to-do.** The due date is a date in the owner's zone; the planned time is a start and an end with their zone. Dragging the block changes only the planned time; removing it clears only the planned time. A planned time is not a calendar event linked to the to-do: one thing to change means nothing to keep in step and nothing left behind when either side is deleted. When CalDAV comes, a to-do goes out as a VTODO with its due date, and its planned time as the client's scheduling extension or a VEVENT the provider marks as derived, whichever the clients in use read.
4. **Action items wait for their owner.** An action item becomes a pending to-do of the person it names, or of the meeting's organizer when it names nobody; the organizer can give it to someone. It is proposed once per action item, through the authorized, idempotent flow RTC-048 requires, and a dismissed one is not proposed again.
5. **Agents take over in three ways, each turned on by the person and allowed by the organization**: doing a to-do as an agent task under the person's narrowed delegation; managing the list, planning, moving, reminding and following up, proposing by default and acting within the person's rules; and confirming pending to-dos that match the person's rules. Every change an agent makes is marked as its own and can be undone. None of this is in the first release.

## Consequences

- The roadmap gets a section "Calendar and to-dos" with packages L1 to L4: the calendar on its own store, the `todos` module with the Tasks view and the calendar's marks and blocks, pending to-dos from minutes, and agents taking over. The P1 bullet for the calendar becomes connections only.
- `modules/todos` is made in L2 with `pnpm new:module`; until then the calendar's documents describe it.
- The calendar's design changes from "a contract and a first provider connecting outside" to "its own store first, outside providers later".
- A to-do's source is a resource reference with an anchor, so the link back to minutes is checked against the reader's access each time it is opened.
- The port for busy time is a new core interface, added in a small commit of its own when L2 starts.
