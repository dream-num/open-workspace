# Workbench design

## Registration

The server manifest makes the module known to the platform and the start page resolver. The client manifest registers a dashboard icon, requests the launcher footer and opts into the existing start page choices. Google shares the last row with Admin when both apps are offered. Slack keeps Workbench first on the rail by default. The lazy page uses PageSurface. This keeps the start page independent of interface packs, Sites and the personal secretary.

## Reads

Management responsibilities serves **notice**, **carry out** and **review**. It reads installed apps on demand with the current session and up to three concurrent reads. A failed read names the affected app. Navigation, focus, relevant live events and manual refresh re-evaluate the list. The overview reads pending access requests for its indicator without loading the management view. Both reads use the existing request decision check.

Groups and rooms require a management role. Calendars require management access to a non-primary shared calendar. Shared drives require access management at the drive root. Approval templates and flows use the server's per-item edit flag. Active projects use management access. Shared agents distinguish the responsible member and named maintainers from a broader administrative scope. The project and request lists link to their apps when a response reaches its limit. This view stores no grants or business settings. Each app checks its own target and all writes still use the original capabilities.

The inspector takes a selection from the dashboard's loaded records. It applies its own period, category and secondary filter. Opening or closing it does not change the main feed or require another event store.

The shell supplies the file catalog. The client runs at most three source readers concurrently. The time window starts at local midnight using the viewer’s time zone and week preference. It ends at the next midnight after the last selected date or the current instant, inclusive, for today. Each range uses a half-open interval in epoch milliseconds. The upcoming agenda covers today and six more local dates. The page refreshes on a date change and on return after two minutes. Changing ranges cancels obsolete requests.

## Current task distribution

Read the existing Tasks list once. Use one row per task id, with the assignee taking precedence over the owner. Exclude dismissed items and tasks without due dates from the distribution. Date-only deadlines keep their civil date. Timed deadlines use the viewer's local date. Use the task service's overdue flag and put each remaining item in exactly one of done, overdue or pending. The current week and month include future deadlines up to their last calendar day. Refresh at midnight and at the next deadline. Status selection filters the live task list independently of the history chart.

The creation highlight uses distinct accessible file ids and original creation timestamps before daily folding. The approvals highlight uses the same final resolution query as the secretary report, even without an assistant. Both open the source list. A failed read never becomes a zero. A bounded list needs a confirmed additional item before showing a plus.

## Personal overview

The read-only capability `workbench.activity.list` takes the time interval and source types. HTTP, MCP, CLI and automation use the same implementation. The execution context supplies the actor and workspace. Existing event and audit repositories filter and paginate before the UI aggregates. The outbox supplies confirmed changes. Audit attribution excludes identified delegated agent work. Every resource is checked again under the caller’s current access through its owning capability. This read creates no activity table, snapshots or additional tracking events.

The worker and the history capability use the same organization setting, `workspace.events.storageDays`. The server returns the effective number of days even when the client requests no event sources. It clips earlier timestamps and marks clipped reads partial. The picker counts local dates including today. On refresh, a selection that no longer fits resets to this week. Periods over 31 days group the chart by month. Selecting one of those months shows the dates in the selected interval.

Increasing retention cannot recover deleted events. Beyond the shortest retention option, compare successful writes against retained events by request ID. Only explicit resource-bound audit facts can supplement missing events. A gap marks the affected source partial. A plus sign identifies a known lower bound and a dash indicates an unavailable value. A failed service or an unconnected mailbox cannot establish zero. The same dated entries feed the metrics, chart and history list. See [decision 0122](../../docs/decisions/0123-activity-retention.md).

| Source | Counted records |
| --- | --- |
| Tasks | Completion events, including work later reopened. Skipped occurrences are excluded. Current work uses the assignee, falling back to the owner, and excludes dismissed items. |
| Calendar | Scheduled starts on owned calendars and invitations, excluding declined or hidden occurrences. The agenda includes events still in progress. Only the next event requests attendee details. Optional Calendar insights supply scheduled meeting and focus minutes on the primary calendar and invitations. They do not establish attendance. |
| Drive | One creation or edit per file per local day. Creation takes precedence over edits. The current catalog supplies file names and links. Recent opens are separate and omit untouched starter files. |
| Mail | Page through Inbox and Sent for each readable personal mailbox by received time. Changed totals, duplicate pages and incomplete reads flag partial coverage. Moving a message out of those folders changes the count. |
| Chat | One conversation per day in which the viewer posted. Mentions, threads and manual unread marks contribute to current unread indicators independently. |
| Approvals | Submission, decision and return actions. The current pending inbox and sent requests are independent of this count. |

Only subjects, conversation names and correspondents appear in the communication list. It places mentions first, then unread items. No message body appears on this page.

## Connections and current work

Workbench matches the activity rows to the first 200 active projects returned for the viewer using resource type and ID. A file linked at several versions contributes once per project. Linking both a calendar and a series on it counts each occurrence once. The global total counts each source entry once, even across several projects. Project names and activity titles require separate successful reads. Cards show the latest linked work, member counts and outstanding tasks. The agenda and project lists allow scrolling and show more in batches of twelve.

The activity list starts with five rows and can expand. The Files category can filter the list and chart by registered file kind. Period and project selections leave open tasks, pending requests, active flows, the agenda and the three most recently opened files unchanged. Links lead to the owning apps for the full lists.

## Actions

Creation controls live in the section they affect. The task form writes through Tasks. New and uploaded files use the shared creation policy and storage API. Project and group creation check the viewer’s existing permissions. Calendar, Chat, Mail, Projects, Groups and Studio open their own editors or dialogs.

The secretary menu builds an editable draft for the selected period with source links, incomplete coverage and omitted row counts. Confirm completed tasks against current state, completion time and the person who completed them. Read the viewer’s approved requests by final resolution time, including requests opened earlier. The list returns up to 200 approved requests for that period. The footer and reports show 200 at the limit and 200+ only when the service confirms another matching record. The editable draft links up to eight requests and avoids an exact omitted count when the total is unknown. An approval establishes authorization only. Changed primary project files are references for verification. Open work is a separate follow-up section. Missing outcomes prompt the author to confirm deliverables. The menu never sends or publishes automatically.

Switching workspace, principal or available sections replaces the view and cancels pending reads. Each failed section reports its own status. Refresh starts a new read without any writes. Source apps own the data, permissions, notifications and actions. Workbench has no cross-user storage, separate task model or server mutation.
