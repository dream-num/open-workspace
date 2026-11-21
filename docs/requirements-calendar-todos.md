# Open Workspace supplementary requirements: Calendar and to-dos

Version: 1.1
Date: 2026-11-21
Main document: [Open Workspace architecture requirements](requirements.md) v1.2; [requirements-rtc-meet.md](requirements-rtc-meet.md) for meeting minutes
For: product, front end and back end, the Calendar and to-do modules, Meet's minutes, Copilot and agents, testing

Written in English from the owner's draft of 2026-11-21, which was in Chinese, and completed with the owner's answers of the same day: calendars and to-dos are kept in the workspace's own database; an action item drawn from minutes waits for its owner's confirmation, or the organizer's when it names no owner; and agents will later take to-dos over in three ways, by doing them, by managing the list, and by confirming what rules allow. Version 1.1, of the same day, adds the owner's further answers: a due date can carry a time and the calendar shows it; repeating to-dos, steps inside a to-do and related members picked with @ are in the first release, the @ being the workspace's shared mention ([requirements-people-and-mentions.md](requirements-people-and-mentions.md)); Tasks is reached from Calendar's switch, without a tile of its own; and the agents of section 3.5 are each person's Workspace Agent ([requirements-workspace-agent.md](requirements-workspace-agent.md)). The choices are recorded in [decision 0029](decisions/0029-calendar-and-todos.md), the design in [modules/calendar/DESIGN.md](../modules/calendar/DESIGN.md) until the `todos` module has its own, and the packages L1 to L4 in the [roadmap](roadmap.md#calendar-and-to-dos).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal and terms

A person switches between **Calendar** and **Tasks** at the top of Open Calendar. People and agents create to-dos; each can carry where it came from, a due date and a planned time to work on it. The calendar shows when a to-do is due and when it is planned, and finishing it in either view finishes it in both.

| Term | Meaning |
| --- | --- |
| To-do | Something a person means to do, shown under **Tasks**. In code and in these requirements it is a to-do, apart from the platform's background tasks and an agent's task, which are other things |
| Pending | A to-do someone or something proposed and its owner has not yet accepted: action items drawn from minutes first |
| Source | What a to-do came from, kept as a reference: minutes and the action item in them, a message, a document, a mail |
| Due | The day it must be done by, and optionally the time on that day |
| Planned time | A block in the calendar when the person means to work on it. It is not the due date, and moving one never moves the other |
| List | Where to-dos are kept: "My tasks" first, others the person makes |
| Step | A to-do inside another, one level deep |
| Related member | A person added to a to-do with @, who sees it and follows it without owning it |

Out of scope here: the calendar's events, invitations and free and busy as such, which COM-07 and G4 cover and package L1 builds; reminders by mail.

## 2. The references

Measured and compared when built, by [ui/references.md](ui/references.md) and [ui/calendar.md](ui/calendar.md). Google Calendar shows Google Tasks beside events, with a task's date in the grid and a list of tasks in a panel; Google Tasks keeps lists, dates, details and a link to the Doc, Chat or mail a task came from. Where they and these requirements differ, these requirements govern: here a to-do's due date and its planned time are two things, and action items from meetings wait to be confirmed.

## 3. Requirements

### 3.1 Two views, one to-do

**CAL-001 P0 Calendar and Tasks at the top**
Open Calendar has two views a person switches between at its top: **Calendar**, the grid of days and hours, and **Tasks**, the lists of to-dos. The view chosen is remembered. Both show the same to-dos; nothing is copied between them. Tasks has no tile of its own in the launcher: it is reached from this switch, and later from the side panel of other apps.

**CAL-002 P0 What a to-do holds**
A title; notes; its list; its state (pending, open, done); a due date, with a time or without, or none; a planned time or none; a repetition or none; its steps; its related members; its source or none; who created it (a person, a person's Workspace Agent, or a program) and when; when it was done. Its owner is the person whose list it is in.

**CAL-003 P0 People and agents create to-dos**
A person creates a to-do in Tasks, from the calendar's Create menu, or by clicking a day. An agent or program creates one through the to-dos' capabilities (AGF-001), as the person it acts for: one the person asked for in that moment, such as "remind me to send the report", goes straight into their list; one an agent proposes on its own goes to pending (CAL-010).

**CAL-004 P0 The Tasks view**
To-dos by list, with filters for pending, overdue, today, upcoming, without a date, assigned to me, shared with me and done. Each shows its title, its due date and time (overdue marked), its planned time, its repetition, how many of its steps are done, the faces of its related members, a mark of its source, and a check to finish it. A to-do is edited in place or in a panel; to-dos are reordered by dragging within a list and moved between lists.

**CAL-005 P0 Repeating to-dos**
A to-do repeats daily, on chosen weekdays, monthly, yearly or by a custom rule (RRULE, as events do, G4), from a start and until a date, a count or never. Finishing one makes the next occurrence with its due date, and its planned time moved by the same step; changing the repetition changes the occurrences still to come. Skipping one occurrence leaves the others.

**CAL-006 P0 Steps**
A to-do holds steps, one level deep, each with a title, a check and, if wanted, its own due date and time and its own planned time. Steps are reordered by dragging; a to-do shows how many are done. Finishing the to-do with steps still open asks whether to finish them too; finishing every step leaves the to-do open, for its owner to finish. A step can be made a to-do of its own, and a to-do a step of another.

**CAL-007 P0 Related members and assigning, with @**
In a to-do, typing @ opens the workspace's shared people picker (PEO-003) and adds the person chosen as a related member; a mention in its notes does the same. Related members see the to-do under "Shared with me", follow its changes and are told when it is done or its dates change; they change only what its owner lets them. Assigning gives the to-do to one person: it arrives in their pending (CAL-010) and becomes theirs once they confirm, the one who assigned it staying a related member. Adding someone grants them that to-do and nothing else: its source stays under its own access (CAL-013, PEO-005).

### 3.2 Receiving to-dos

**CAL-010 P0 Pending**
What an agent proposes, action items from minutes above all, arrives as pending: shown at the top of Tasks with a count, apart from the person's own to-dos, and nowhere in the calendar. The person confirms it, with any change to its title, due date or list, or dismisses it. A confirmed to-do needs no date: it goes into the list without one and can be given a date and a time later.

**CAL-011 P0 Action items from minutes go to their owner**
When minutes are made (RTC-046), each action item becomes a pending to-do of the person it names as owner. An item that names no owner goes to the meeting's organizer, who confirms it as theirs or gives it to someone, which sends it to that person's pending. A due date the minutes read from the meeting ("by Friday") is read against the meeting's date and time zone; one the minutes leave unknown stays empty, never guessed (RTC-046).

**CAL-012 P0 Once**
Making the minutes again, or a flow that runs twice, proposes each action item once: a to-do remembers the action item it came from, and a second proposal for it changes nothing, or, when the minutes changed the item, says so on the pending one. An item a person dismissed is not proposed to them again.

**CAL-013 P0 Back to the source**
A to-do keeps its source as a reference with an anchor: the minutes, the action item in them and the moment of the recording it rests on. Clicking the source opens it there, under the person's own access now; without access it says so and shows nothing of it. Finishing, moving or editing the to-do leaves the source as it was.

### 3.3 Times

**CAL-020 P0 The due date in the calendar**
A to-do with a due date shows a "Due" mark in the calendar: in the day's all-day row when it has no time, and at its time in the grid when it has one, drawn as a mark, not a block, so it takes no time and makes no one busy. It shows its title, done or not. Clicking it opens the to-do. The due date and time are changed in the to-do's panel; dragging the mark to another day or time is the one way to move it in the calendar, and it is distinct from planning a time.

**CAL-021 P0 Planning a time**
A person plans a time for a to-do by dragging it from Tasks onto the grid, or choosing a time in its panel. The planned time is a block in the calendar, drawn apart from events. Dragging or stretching the block changes the planned time only; the due date stays. A planned time after the due date is allowed and is marked.

**CAL-022 P0 Removing the planned time**
"Remove from calendar" takes the block away and nothing else: the to-do stays in its list, with its due date, to be planned again.

**CAL-023 P0 Others see busy**
A planned block makes the person busy in free and busy, as an event they made would, unless they mark it free. Others see "busy", never the to-do's title or source.

**CAL-024 P0 Time zones**
A due date without a time is a date in the owner's time zone and stays that date if they travel; a due date with a time, and a planned time, are times with their zone and keep their instant (G4). The calendar shows them in the person's zone. Reminders before a due time follow the person's notification settings (K3).

### 3.4 State

**CAL-030 P0 Done is done everywhere**
Finishing a to-do in either view, or through an agent, a program or the command line, finishes it in both views at once: the open views of the same person, on any device, show it done within 2 seconds. The calendar keeps a done to-do's mark and block, struck through, unless the person hides done ones. Undoing it reopens it everywhere.

**CAL-031 P0 Every change is an event**
Created, confirmed, dismissed, changed, planned, unplanned, done and reopened are declared events (AGF-003), so flows and outside programs follow them, and agents can act on them.

**CAL-032 P0 Access**
A to-do is seen by its owner, the one who made or assigned it, and its related members; nobody else sees it, and an administrator manages to-dos only as Admin manages a person's data, without reading them in passing. An agent, the person's own Workspace Agent included, reads and changes them only within its person's access and delegation (AG-02, WSA-002).

### 3.5 Agents take over, later

The owner asked for all three. Each person's Workspace Agent does them ([requirements-workspace-agent.md](requirements-workspace-agent.md)), within the autonomy its person and the organization allow (WSA-011); they come after the first release.

**CAL-040 P1 An agent does a to-do**
A person hands a to-do to an agent, "draft the weekly report", say. The agent works on it as a task under the person's delegation, narrowed to what the to-do needs, as CHAT-101 says; the to-do shows that the agent is working, waiting for input or done, and links what it made. The person looks at the result and finishes the to-do; an agent never finishes a to-do it did by itself unless the person's rule says so.

**CAL-041 P1 An agent manages the list**
An agent plans times for to-dos with due dates in free time before they are due, moves blocks when an event takes their time, reminds the person of what is due and overdue, and follows up what has been left. By default it proposes and the person accepts; the person can let it act within rules, such as "plan my to-dos inside working hours". Every change it makes says it was the agent's and can be undone.

**CAL-042 P1 An agent confirms by rule**
The person sets rules for pending to-dos that may be confirmed without them, such as "action items from meetings I organized, with a due date". An agent confirms those, each marked as confirmed by rule and undone with one step; anything outside the rules stays pending.

## 4. Non-functional requirements

| Id | Requirement |
| --- | --- |
| CAL-050 | A list of 2,000 to-dos opens within 1 second; a change in one view shows in the other, and on the person's other devices, within 2 seconds (with the live channel, K2) |
| CAL-051 | Every text is a message in every interface language; dates and times follow G4 and G7 |
| CAL-052 | The Calendar and Tasks views are usable from the keyboard, the drag included, as Google Calendar's are |
| CAL-053 | The to-dos' capabilities are served over HTTP, MCP, the command line and flows like every other (AGF-001) |

## 5. Acceptance scenarios

| Id | Scenario | What must be observed |
| --- | --- | --- |
| LAT-01 | The owner's example: an agent draws "Finish the weekly report by Friday" from minutes; the person confirms it; plans it on Thursday 14:00–15:00; finishes it in the calendar; switches to Tasks | Friday shows the Due mark; Thursday shows the block; after finishing in the calendar, Tasks shows the same to-do done; its source opens the original minutes at the action item |
| LAT-02 | A pending to-do is confirmed without a date | It is in the list without a date, nowhere in the calendar; giving it a date later shows the Due mark |
| LAT-03 | The block is dragged from Thursday 14:00 to Wednesday 10:00, then stretched to two hours | The planned time changes; the due date stays Friday |
| LAT-04 | The due date is moved from Friday to Wednesday in the panel | The Due mark moves to Wednesday; the block stays on Thursday and is marked as after the due date |
| LAT-05 | "Remove from calendar" on the block | The block goes; the to-do stays in its list with its due date and can be planned again |
| LAT-06 | Finishing in Tasks with the calendar open on another device; undoing it | The other device shows it done within 2 seconds, then open again |
| LAT-07 | Minutes with three action items: one naming Bob, one naming the organizer Ada, one naming nobody | Bob's pending has his; Ada's pending has hers and the one without an owner; Ada gives that one to Grace, and it moves to Grace's pending |
| LAT-08 | The minutes are made again | No action item is proposed twice; a changed one says so on its pending to-do; a dismissed one does not come back |
| LAT-09 | The person loses access to the minutes | The to-do stays; its source says it cannot be opened and shows nothing of it |
| LAT-10 | A person asks Copilot to "remind me to send the contract tomorrow"; an agent on its own proposes another to-do | The first is in the list, due tomorrow; the second is pending |
| LAT-11 | The same through MCP and the command line (`open-workspace todos item create --title … --due …`) | The to-do is made as the person, the audit names the app, the event `todos.item.created` is published |
| LAT-12 | A colleague looks at the person's free and busy on Thursday | 14:00–15:00 is busy, with no title |
| LAT-13 | The person moves from Tokyo to London | The due date is still Friday; the block is at the same instant, shown at London's time |
| LAT-14 | A to-do due Friday 17:00 | The Due mark sits at 17:00 in Friday's grid, takes no time and leaves free and busy unchanged; a reminder comes before it as the person's settings say |
| LAT-15 | "Send the weekly report" repeats every Friday at 17:00, planned Fridays 15:00–16:00; this week's is finished | Next Friday's occurrence appears with its due time and block; changing the rule to Thursdays moves the ones still to come only |
| LAT-16 | A to-do with three steps; two are checked; then the to-do is finished | It shows 2 of 3; finishing asks whether to finish the third; a step with its own due date shows its own mark |
| LAT-17 | Ada types @ in a to-do and picks Bob, then assigns it to Grace | Bob sees it under "Shared with me" and is told of its changes; Grace finds it in pending and owns it once she confirms; neither gains access to the minutes it came from |
| LAT-20 | Later: a to-do is handed to an agent | The to-do shows the agent working, then a draft linked; the person finishes the to-do; the agent could not read what the person may not |
| LAT-21 | Later: the agent plans to-dos due this week inside working hours, then a meeting takes one block | Blocks land in free time before each due date; the taken block is moved, said to be the agent's, and can be undone |
| LAT-22 | Later: a rule confirms action items from meetings the person organized | Matching items are confirmed and marked so; others stay pending; one is undone in one step |

## 6. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| CAL-001 to CAL-004, CAL-020 to CAL-024 | COM-07, COM-08; G4 for time types, G7 for each person's zone |
| CAL-010 to CAL-013 | RTC-046 to RTC-048: action items are drafts, made into to-dos by an authorized, idempotent flow |
| CAL-003, CAL-031, CAL-053 | AGF-001 to AGF-006 |
| CAL-007 | PEO-001 to PEO-007, the shared people and mentions |
| CAL-005, CAL-020, CAL-024 | G4: RRULE, times with their zone |
| CAL-032, CAL-040 to CAL-042 | AG-02 to AG-04; agent tasks as in CHAT-101; WSA-002, WSA-011, WSA-023 |
| CAL-050 | The live channel, K2 |

## 7. Settled

By the owner, 2026-11-21: a due date may carry a time, and the calendar shows it; repeating to-dos, steps and related members picked with @ are in the first release; the @ is a capability every app shares; Tasks has no launcher tile and is switched to from Calendar; Google Calendar's Tasks view is measured when L2 starts.

## 8. Open

- **Syncing out.** CalDAV for events and to-dos (VTODO), and connecting Google's and Microsoft's calendars, after the first release, as the owner chose to keep them in the workspace's own database first.
- **Comments on a to-do** by its related members. Proposed P1, on the same comments as documents'.
