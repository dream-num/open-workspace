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

Needs: L2, R7. Each action item proposed once to its owner or the organizer through `todos.item.create`, found again by its source and anchor, confirmed, edited, given or dismissed; the link back to the minutes at the action item. Proves LAT-01 from minutes, LAT-07, LAT-08.

## L4: Agents take the to-dos over

Needs: L2, WA2. Doing a to-do as an agent task, managing the list within the agent's autonomy, confirming by rule. Proves LAT-20 to LAT-22.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
