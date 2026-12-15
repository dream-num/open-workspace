# Calendar: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## G4: Time and business calendars

Needs: G1, G2.

1. The server side starts: `calendar.timezone.list` and `calendar.time.resolve`. Done
2. Business calendars with versions on both databases, their capabilities and event. Done (migration 166)
3. The event types, series, exceptions and iCalendar for L1. Done in `platform/intl`

Proves: GAT-13, GAT-15 and GAT-17 through HTTP and MCP; GAT-14 to GAT-16 for events at the level of `platform/intl`, to be shown again with stored events by L1.

## L1: The calendar on its own store

Needs: W5, W7, G4.

1. Calendars and events in the workspace database, in both of its forms, behind the calendar contract, stored as `EventSeries` of `platform/intl` with their `uid`, kind of time, zone and policy. Done (migration 173)
2. The grid following Google Calendar: day, week and month, the small month, the event dialog. Done
3. Creating and changing events, free and busy, details visible apart from busy. Done
4. The `calendar.*` capabilities and events, over HTTP, MCP, the command line and flows. Done
5. The event editor saves repeat intervals and personal reminder leads. The durable worker follows moves, deletions, personal settings, access, declined invitations and viewer time-zone changes. Verified in `apps/api/src/calendar-reminders.test.ts` on both databases and in `tests/calendar-reminders.spec.ts`. `apps/api/src/calendar-reminder-events.test.ts` checks actor-only history and Flow delivery for changes to personal reminders.

Proves: AT-36, GAT-14 to GAT-17, through HTTP and MCP on both databases (`apps/api/src/calendar.test.ts`) and in the page (`tests/calendar.spec.ts`).

## L2: To-dos in the calendar

Needs: L1, K2, and the `todos` module's place made in the same package.

1. The port for busy time in the core, in a commit of its own. Done (`BUSY_TIME`, `platform/server-core/src/busy.ts`), provided by this module and asked in `calendar.freebusy.query`
2. The Calendar and Tasks switch at the top. Done, remembered per person; Tasks is `client/Tasks.tsx`
3. Due marks and planned blocks drawn from `todos.item.list`; dragging a block, moving a Due mark, removing from the calendar. Done (`client/TodoMarks.tsx`, `client/tasks-layout.ts`), from the keyboard too
4. Live updates from `todos.item.*` events. Done

Proves: LAT-01 with a to-do made by hand, LAT-03 to LAT-06, LAT-12 to LAT-16, over HTTP and MCP on both databases (`apps/api/src/todos.test.ts`) and in the page (`tests/todos.spec.ts`, written for CI).

## Knowledge candidates (KAT-01)

Check mixed private candidates, recurrence overrides and unrelated events in the API's `knowledge-workday.test.ts` and `knowledge-calendar-candidates.test.ts` on both databases.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## BP2: Public appointment booking pages

The organizer creates a draft, sets its weekly local hours and booking limits, and publishes or withdraws its public link. The public page shows available dates over six weeks and one to seven columns of starts in the visitor's zone. A confirmed booking creates one busy Calendar event, an optional Open Meet meeting and a guest confirmation through the installed outbound mail service. The organizer can include a calendar invitation by sharing their email address. Cancellation releases the reserved time and invalidates the linked room. Track the package in [#599](https://github.com/dream-num/open-workspace/issues/599).

1. Share the organizer's schedule and the visitor's page, slot and booking contracts. Specify which private data each response may carry.
2. Use Calendar's time service and busy intervals to compute slots. Verify booking horizons, buffers and daily caps, including across both daylight-saving transitions.
3. Reserve each booking under a transaction on the organizer's calendar. Recheck its schedule publication and availability at the write boundary. Exercise simultaneous visitors, change or withdrawal, and repeated requests on both database adapters.
4. Link the actual event and meeting. Deliver the confirmation to an isolated mailbox. Exercise public booking and the organizer's HTTP, MCP and browser controls, including keyboard and phone access.

The [appointment options case](../../tests/calendar-booking-options.spec.ts) checks date adjustments, formatted description and link editing, required and optional guest questions, custom email reminders, publication, reopening and discarding changes, and the private organizer event. The [mail suite](../../apps/api/src/workspace-mail.test.ts) advances the worker clock through three deadlines, checking actual SMTP delivery and suppression after cancellation on both databases. These extend APT-01 through APT-04 for the prepare and discuss stages.

The [organizer and availability suite](../../apps/api/src/calendar.test.ts) exercises HTTP and MCP, including scoped grants, stale revisions, rotated links and private busy events. The [reservation suite](../../apps/api/src/workspace-mail.test.ts) races two published pages against the same time and verifies one private event, one native Meet meeting and one confirmation at an isolated SMTP relay, retries, rollback, module disablement and guest-specific cancellation on SQLite and PostgreSQL. The [public booking browser test](../../tests/calendar-booking.spec.ts) covers anonymous selection in two zones, a changed offer, a competing guest, receipt recovery after a lost response and the emailed cancellation link on both databases. With the confirmed appointment still in place, the unsigned visitor sees the buffer, lead, horizon and daily cap take effect separately. Cancellation releases the cap and reopens the time. The Chrome scenarios also check matching invitation and cancellation UIDs, a second booking without a meeting, and two signed-in participants entering the same meeting from the email link. The [organizer browser case](../../tests/calendar-booking-owner.spec.ts) covers Calendar’s Create menu and Booking pages, the two-step schedule editor, copying weekly hours, the phone preview, weekly windows ending at midnight, time zone and limits, publication, link sharing, a changed version, withdrawal and a retried create after a lost response. The native Inbox acceptance (`apps/api/src/workspace-mail-native.test.ts`) signs in with the guest's mailbox credentials, reads the delivered confirmation, checks its Meet against the organizer's event and follows the private management link. Replaying the booking leaves one message and one successful delivery task. Both database adapters run the same acceptance.

The [recipient tests](../../apps/api/src/workspace-mail.test.ts) cover a matching verified account, unverified and changed email addresses, another workspace, a scoped program grant and a race with the guest cancellation link. A configured Copilot reads the chosen booking, proposes its cancellation, waits for the recipient to approve and deletes one event. Its recorded model inputs contain the booking reference. The private credential stays in the guest's email. The [desktop recipient scenario](../../tests/calendar-booking-recipient.spec.ts) follows both choices from actual delivered SMTP confirmations on SQLite and PostgreSQL.

## Assistant scheduling

For [#663](https://github.com/dream-num/open-workspace/issues/663), a person can request a time for an unsaved, timed event and one other member. Calendar checks both sources before each model submission and before returning a time. The public protocol, program grant and concurrent change tests run on both databases. The desktop test also requires the organizer to apply the time and save the event. Group scheduling and rescheduling an existing event remain open.

Personal meeting actions can use a deterministic, conflict-checked slot on the employee’s own calendar. The meeting review integration covers a busy morning, a completely booked day, two competing reservations, a review overtaken by another event and an explicitly selected employee zone. The delayed-worker test advances the clock after approval and before the reserved interval can commit.

For CA6 (`wp/ca6-arrange-meetings`), Calendar declares `calendar.defaultReminderMinutes` (default 10 minutes) in `modules/calendar/server/index.ts` and documents it in `modules/calendar/skills/admin-calendar/SKILL.md` so Chat's space agent thread reminders read the organization's default event notification lead.

Private Google meeting sync (#1328) adds separate consent, a native private calendar, incremental reconciliation and invitation responses. Integration acceptance tracks Google- and workspace-originated single and recurring meetings, including changes to one occurrence and cancellation. Independent reschedules are preserved on both copies. Regression coverage exercises incoming deltas, instance lookup and conditional write races, continued synchronization of unrelated meetings and a private owner notification. The notification opens occurrence-specific time choices. The owner can keep either time and resume synchronization. Other conflicting edits remain pending.

BP81 (#1328), carry out and review. Verify extra guests on a single occurrence, Google changes and removals of the room, conference and replies, partial roster retries and the pending count after refresh. Check the next occurrence against the unchanged series.

BP81 (#1328), notice and carry out. Cover Google offline consent, automatic renewal, provider outages, concurrent workers, revocation, owner-only recovery and a write downgrade in the Calendar tests. Check the callback and MCP launch on both databases and the reconnect link and cancellation in the browser. Keep legacy manual links separate.
