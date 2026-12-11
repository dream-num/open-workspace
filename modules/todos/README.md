# Todos

To-dos people and agents keep: lists, due dates and planned times, repeats, steps, related members and where each came from. The interface calls them **Tasks**; in code they are to-dos, never tasks, which are the platform's background work and an agent's ([decision 0029](../../docs/decisions/0029-calendar-and-todos.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | L2, L3, L4, in the [roadmap](../../docs/roadmap.md#calendar-and-to-dos) |
| Requirements | [CAL-002 to CAL-007, CAL-010 to CAL-013, CAL-020 to CAL-032, CAL-040 to CAL-042](../../docs/requirements-calendar-todos.md); AGF-001 to AGF-006 |
| Depends on | `platform/server-core`, `platform/intl`; the authorization service for who sees what; the calendar's `BUSY_TIME`, the directory, notifications and tasks where they are there |
| Today | MN1: someone added with @ is told after the organization's delay, which the notifications module keeps; the module publishes `todos.mention.removed` when a related member is taken out and when a to-do with related members is deleted, so that one still held is told nothing, and the calendar's Tasks view and grid show the platform's notice, whose Undo takes the person out again (`modules/calendar/client/TodoMentionNotice.tsx`; `apps/api/src/mention-delay.test.ts`, `tests/mention-delay.spec.ts`). L2: `server/` keeps lists and to-dos on both databases (migrations 181 and 445) and serves `todos.list.*` and `todos.item.*` over HTTP, MCP, the command line and flows, each change a declared event: starring (`starred` and the `starred` view/filter), a due date or a due time in its zone, a planned block apart from it, repetitions that make their next occurrence, steps one level deep, related members added as mentions, assigning through the assignee's pending, proposals waiting in pending, and a source shown only to who may read it now. Planned blocks count as busy in the calendar's free and busy (`BUSY_TIME`), the people a to-do is shared with are registered with the directory, related members are told of dates and done, and a due time is reminded before it. The page is the calendar's: Open Calendar's Tasks view and the Due marks and planned blocks in its grid (`modules/calendar/client`). Owners can give an open task to their personal agent, request revisions to its editable draft and accept it before marking the task complete. The organizer can enable a private Flow to deliver cited meeting actions to the right employee for confirmation. Pending actions open their exact minutes passage when the reader has access. L4 covers handing an accepted item to the employee’s agent. From My task rules, an employee may enable planning before due dates and confirmation of dated actions from their own meetings. Each change shows the agent and offers undo. CA4: lists may be shared with `chat.conversation`, and `SPACE_TODOS` backs each unencrypted Chat space's shared task board (`space:<conversation>`) with membership-bound access, private commitment proposals, and owner-only completion. |

## Owns

- Lists of to-dos, "My tasks" first, shared at read or write
- To-dos with their due date, planned time, repetition, steps, related members, assignee, source and who made them
- The events `todos.item.*`, `todos.list.*`, `todos.mention.created` and `todos.mention.removed`

## Offers to others

Workspace search indexes tasks and subtasks (SRC-002a). Each result is checked against the current task and its list or parent. Dismissed tasks disappear from results immediately.

- `todos.list.*` and `todos.item.*` capabilities for Calendar, Copilot, agents, flows and programs. Each declares its grant on a list or to-do. Assignment reaches the assignee (AGP-024, AGP-025).
- Its planned blocks as busy time through `BUSY_TIME`, and the people it shares to-dos with through `DIRECTORY`
- Space task lists and commitment proposals through `SPACE_TODOS`, and `chat.conversation` subjects on `todos.list.share` (CA4)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| L2 | The module's place; lists, to-dos with a source, a due date with or without a time and a planned time, repeating to-dos, steps, related members and assigning with @; the capabilities, events and commands; the port for busy time | done |
| MN1 | `todos.mention.removed` beside the mention's event, and the platform's notice with Undo in the calendar's page (decision 0094) | in progress on `wp/mn1-mention-delay`: `apps/api/src/mention-delay.test.ts` (both databases), `tests/mention-delay.spec.ts` |
| L3 | Pending to-dos from minutes: each action item proposed once to its owner or the organizer, confirmed, edited, given to someone or dismissed; the link back to the minutes at the action item | done ([#892](https://github.com/dream-num/open-workspace/pull/892)) |
| L4 | A person hands an open to-do to their private agent, reviews the editable draft and marks the task complete (LAT-20). Employees may preview and accept one suggestion, or opt in to planning and confirmation rules. The owner can undo the agent’s work. | done, LAT-20 to LAT-22 ([#914](https://github.com/dream-num/open-workspace/pull/914)) |
| CA4 | Lists shared with `chat.conversation`; space-bound shared lists (`space:<conversation>`), idempotent private commitment proposals, and owner-only completion via `SPACE_TODOS` (AGH-230, AGH-231, AGH-234) | in review ([#1028](https://github.com/dream-num/open-workspace/issues/1028)) |
| BP83, BP88 | Decision execution-plan task links and availability constraint (`BP83`), and `task` anchors (`BP88`) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A due date and a planned time are two fields: moving or removing one never changes the other
- A to-do's source is a reference, checked against the reader's own access each time it is read; adding someone to a to-do grants them nothing else
- Pending to-dos are nowhere in the calendar until they are confirmed
- The calendar reads to-dos through these capabilities, never these tables
