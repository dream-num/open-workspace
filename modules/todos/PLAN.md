# Todos: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## L2: To-dos

Needs: L1, K2, PE1. Together with the calendar's steps of L2 ([modules/calendar/PLAN.md](../calendar/PLAN.md)).

1. The module's place, made with `pnpm new:module todos --server`. Done
2. Lists and to-dos behind a repository, on memory and both databases (migration 181). Done
3. The capabilities and events, who sees what through the authorization service, the busy time for the calendar, the directory's places, notifications and reminders. Done
4. The scenarios over HTTP and MCP on both databases (`apps/api/src/todos.test.ts`), the command line (`tests/cli.spec.ts`) and the page (`tests/todos.spec.ts`). Done

Proves: LAT-01 with a to-do made by hand, LAT-02 to LAT-06, LAT-09 to LAT-17.

## L3: Pending to-dos from minutes

Needs L2 and R7. The organizer can enable the meeting-action Flow or use `minutes.summary.propose`. The employee confirms, edits, transfers or dismisses the pending item. The source opens the cited recording time when the reader has access. LAT-01 from minutes, LAT-07 and LAT-08 are exercised in `apps/api/src/meeting-action-todos.test.ts` on both databases and in `tests/meeting-action-todos.spec.ts` through Calendar and Tasks.

## L4: Agents take the to-dos over

Needs: L2, WA2. Doing a to-do as an agent task, managing the list within the agent's autonomy, confirming by rule. Proves LAT-20 to LAT-22.

The owner [authorized LAT-20](https://github.com/dream-num/open-workspace/issues/81#issuecomment-7275729005). `todos.item.delegate` starts a private agent run from an open to-do. The owner receives a Smart Doc to edit and can ask for changes or accept it with `todos.item.review`. Acceptance leaves the task open for the owner to mark complete. LAT-21 and LAT-22 use employee-owned rules in Tasks. A person can preview and accept a single suggestion or enable the weekly planning or organized-meeting rule. The agent rechecks availability, the administrative ceiling and source access. Its latest change can be undone from the task. See [the two-database acceptance scenario](../../apps/api/src/personal-task-rules.test.ts).

## CA4: Conversation-shared lists and space to-dos

Needs: L2, CA1. Extends `todos.list.share` with `chat.conversation` subjects, provides `SPACE_TODOS` for Chat space lists (`space:<conversation>`) with membership-bound access, idempotent private pending proposals, and owner-only completion/reopen. Verified in `apps/api/src/chat-space-todos.test.ts` on both databases and `tests/chat-space-todos.spec.ts`.

## MN1: mentions told after a delay

The notifications module's package ([its plan](../notifications/PLAN.md#mn1-done)); what is To-dos' own:

- [x] `todos.mention.removed` declared beside `todos.mention.created`, published when a related member is taken out and when a to-do with related members is deleted
- [x] The platform's `MentionNotice` in the calendar's Tasks view and grid, with `mentionMade()` after a save that changed the related members; Undo takes the person out again

## Knowledge candidates (KAT-01)

Test a shared list alongside private tasks and events, then revoke the grant before the next search. Run the API's `knowledge-workday.test.ts` against SQLite and PostgreSQL.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
