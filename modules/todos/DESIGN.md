# Todos: technical design

For a person's indexed search, PostgreSQL can load tasks and their lists together. The service batches ordinary list placements through Authorization and applies the same item rules as a direct read. Space boards, subtasks, agent and grant-bound requests retain the dedicated reader. Results live only for one revision check. Final checks read again after ranking.

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

For explicit task references, todos.item.list accepts ids with an optional timeZone. The repository loads the requested rows and their direct children in the requested workspace. The service checks individual visibility, reuses list access within this request and checks a step through its parent. Steps count toward progress and appear in results only if requested separately. A dismissed item retains the visibility of an individual read. The ordinary calendar list still excludes dismissed items.

## Shape

`server/` only. The page that shows to-dos is Open Calendar's (`modules/calendar/client`: `Tasks.tsx`, `TodoPanel.tsx`, `TodoMarks.tsx`), since Tasks has no tile of its own and is reached from Calendar's switch (CAL-001); it calls these capabilities as any program does. The shapes it reads are repeated in `modules/calendar/client/todos.ts` until this module has a `contracts/` package.

- `server/repository.ts`: the records and the repository interface; `memory.ts` and `testing.ts`, the contract both databases keep
- `server/definitions.ts`: the capabilities' and events' definitions and the view programs read
- `server/service.ts`: the capabilities, who may see what, the busy time, the directory's places and reminders
- `server/index.ts`: the manifest, the setting, the notification texts and the reminder task

## Contracts

```ts
interface TodoView {
  id; list; owner: { id; name? }; title; notes?;
  state: "pending" | "open" | "done" | "dismissed";
  due?: { date: PlainDate; time?: PlainTime; timeZone?: TimeZoneId; at?: Instant };   // a date in the owner's zone, or a time in its zone with its instant
  overdue: boolean;                                                                   // for the viewer's zone
  planned?: { start: LocalDateTime; end: LocalDateTime; timeZone; startAt; endAt; afterDue: boolean };
  busy: boolean; starred: boolean; repeat?: { rule }; series?; parent?; position; steps: { total; done };
  related: { id; name? }[]; membersCanEdit; assignedTo?; assignedBy?;
  source?: { type; id; anchor?; available: true } | { type; available: false };       // asked of the source's module at read time
  createdBy: { kind: "person" | "agent" | "app"; id; name?; for? };
  createdAt; updatedAt; completedAt?; completedBy?; version; access: "manage" | "edit" | "read";
}
```

| Capability | Does | Channels |
| --- | --- | --- |
| `todos.list.list`, `.create`, `.update`, `.delete` | The caller's lists, "My tasks" (`primary:<id>`, there for every member and kept once something is put in it) first, then those shared with them; making, renaming, deleting one's own (never "My tasks") | all |
| `todos.list.access`, `.share`, `.unshare` | Whom a list is shared with: `read` (a viewer of `todos.list`) or `write` (an editor) | all |
| `todos.item.list` | Everything the caller may see, steps included, filtered by `view` (including `starred`), `starred` boolean, or kept to what is due or planned between two instants for the calendar (pending ones left out) | all |
| `todos.item.get`, `.create`, `.update`, `.delete` | One to-do; making one as the person, `proposed` into their pending or as a step; changing it from `expectedVersion` when given | all |
| `todos.item.follow` | Show or hide another member's open or completed space task in My Tasks. Each reader sees only their own `following` flag and optional card reference. Following grants no access or editing rights. The actor-only `todos.item.following` event updates that reader's views without changing the shared task version or modification time. | all |
| `todos.item.schedule`, `.unschedule` | The planned block, and only it | all |
| `todos.item.complete`, `.reopen` | Done in every view; open steps refused until `steps` says `complete` or `leave`; a repeating to-do makes its next occurrence, or `skip` moves on | all |
| `todos.item.confirm`, `.dismiss`, `.assign` | Pending: accepted, with any change of title, due date or list; declined; a to-do given to a member, who owns it once they confirm | all |

Events, carrying ids and field names, never titles or dates: `todos.item.created` (with `state` and `by`), `.confirmed`, `.dismissed`, `.changed` (with `fields`), `.scheduled`, `.unscheduled`, `.completed` (with `next` or `skipped`), `.reopened`, `.assigned`, each about `todos.item` with the to-do as subject, so the live channel sends them to whoever may read it; `todos.item.deleted` and `todos.list.*` about `todos.list`; `todos.mention.created`, the shared mention's event (`MentionCreated`), when someone is added as a related member, and `todos.mention.removed` (`MentionRemoved`) when they are taken out or the to-do is deleted.

The setting `todos.reminderMinutes` (organization and person, 30 by default as Google Calendar's default notification) says how long before a due time its owner is reminded.

## Data

`todo_lists`, `todos` and `todo_people` (migrations 181 and 445, `platform/database/src/schema/todos.ts`). A to-do's row has in columns what it is found by (list, owner, parent, state, starred, the instants its planned block runs between) and the rest as JSON text; `todo_people` holds its related members and its assignee, so "Shared with me" and a person's pending are found by index.

## How it works

- **Who sees what** (CAL-032). A list is its owner's, and is shared through grants on `todos.list`. A to-do is its owner's (the owner of its list), its related members' (to read, or to change when `membersCanEdit`), its assignee's while it waits in their pending, and whoever reads its list. A step goes by its parent. `todos.item` is registered with the authorization service with the same answer, so the live channel and outside subscriptions follow it; a person's Workspace Agent is also held to its own rules there (decision 0032). An administrator reads nobody's to-dos: there is no administrative capability.
- **Task cards** (AGH-231, carry out). When the caller supplies a card message to `todos.item.follow` or `todos.item.confirm`, an existing task source takes precedence. Otherwise Chat must resolve the specified message in the same space to a readable card for this task. A follower's shortcut is private and goes away on unfollow. An assignee accepting from a card sets it as the source of the task. Both use the original message and thread IDs and are rechecked on each read. No titles or subjects are copied into references.
- **The source** (CAL-013, LAT-09). Kept as a reference with an anchor; making a to-do asks whether its maker may read the source, and every read asks again for the reader. Without access the view says `available: false` and nothing else of it.
- **Times** (CAL-024). A due date without a time is a `PlainDate`; with a time it is a wall clock with its zone, and its instant is worked out each time. A planned block is two wall clocks in a zone, kept with their instants for finding a range. A skipped or repeated local time is read as iCalendar reads it (shift forward, the earlier).
- **Repeating** (CAL-005, LAT-15). A rule is counted from the series' first due (`repeat.start`); finishing an occurrence makes a new to-do at the first occurrence after it, its block moved by as many days, its steps copied open, and remembers the one before (`repeat.after`). A new rule moves the open occurrence to the first of the new rule after the last one done, so only what is to come moves. `skip` moves the open one on without finishing it.
- **Steps** (CAL-006). To-dos with a `parent`, one level deep, in the parent's list, appended in order; `position` reorders them. Finishing a parent with open steps is refused with the choices until `steps` is given; finishing every step leaves the parent open. A step becomes a to-do of its own with `parent: null`, and a to-do without steps becomes a step.
- **Related members and assigning** (CAL-007, LAT-17). Adding someone publishes `todos.mention.created`; the notifications module tells them after the organization's delay, and not at all when `todos.mention.removed` follows first (MN1, decision 0094): the delay, the undo and the cancellation are that module's, and To-dos holds no timer. The page shows the platform's notice; its Undo also takes the person out of the related members again, since being related is all the mention did here. Related members are told through the notifications port when the to-do is done, opened again or its due date changes. Assigning makes the to-do pending for the assignee; confirming moves it, with its steps, into their list, the one who assigned it staying related; dismissing gives it back, open.
- **Pending** (CAL-003, CAL-010, LAT-10). `proposed: true` puts a to-do in its owner's pending, apart from their list and nowhere in the calendar; dismissed proposals are kept as `dismissed` so that L3 does not propose them again.
- **Busy** (CAL-023, LAT-12). The module registers with the calendar's `BUSY_TIME`: the open, busy planned blocks of the people asked, as spans with nothing else.
- **Reminders** (LAT-14). Setting or changing a due time enqueues `todos.reminder.send` on the queue `todos.reminders`, to run `todos.reminderMinutes` before it; when it runs it tells the owner only if the to-do is still open and still due then.

## Where L3 and L4 go

- The organizer authorizes `minutes.summary.propose` directly or in a personal Flow. Minutes verifies export access, the current transcript revision and the recorded organizer again inside the Tasks write. The task uses its transcript passage IDs and occurrence within that passage as a repeatable key. Existing JSON rows keep their format. The proposal snapshot lets a pending action reflect changed minutes while preserving employee edits and transfers. The confirmed or dismissed row prevents another delivery. Opening a source rechecks access to the minutes, transcript and original recording.
- The employee's explicit handoff queues a private run. Tasks stores the attempt, run and delivered file as optional JSON on the existing to-do. The worker checks current ownership at each stage. Its Office write uses the employee's current agent rules, a private checkpoint and a per-attempt receipt. Each delivery appears in the agent's existing private activity. Acceptance and completion are separate decisions by the task owner.
- **Space lists (CA4).** `todos.list.share` accepts `{ kind: "chat.conversation", id }` alongside users and groups, so shared-list access follows Chat conversation membership. Chat space lists (`space:<conversation>`) are ensured and updated through `SPACE_TODOS`, sealed with a list boundary (`version >= 1`) so there is no lasting creator bypass, refuse direct deletion, keep unconfirmed proposals private to their owner, and restrict `complete` and `reopen` on space items to their owner alone.

## Open

- **A Tasks page of the module's own.** The page is the calendar's, because client-core has no app without a launcher tile and Tasks must not have one (CAL-001). When the side panel of other apps comes (Google Tasks beside Gmail and Docs), the Tasks view should move to a client of this module, with the contracts in `contracts/`.
- **Dragging a to-do from Tasks onto the grid** (CAL-021). Tasks and the grid are two views behind the switch, so a planned time is chosen in the to-do's panel, or the block is moved in the grid. Google's way, Tasks in a side panel beside the grid, comes with the side panel.
- **Who is "the one who made it"** (CAL-032). Today the maker of a to-do in someone else's list reaches it through that list; a maker who is neither owner, list reader nor related member does not see it.
- **Deleting is told to the list's readers only**: a deleted to-do has no subject any more for the live channel to ask about, so `todos.item.deleted` is about its list, and a related member's open view finds it gone on its next read.
- **Comments on a to-do** by its related members (requirements, section 8).
