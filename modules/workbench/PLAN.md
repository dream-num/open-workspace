# Workbench acceptance

| Scenario | Evidence |
| --- | --- |
| Inspect a summary total, secondary count and individual chart bucket. Keep the dashboard in place when dismissing the details. | [Workbench](../../tests/workbench.spec.ts) |
| Open a recent document and see the same saved thumbnail in Drive and Projects. | [File covers](../../tests/covers.spec.ts) |
| An administrator chooses the organization start page. Deep links, group settings and personal preferences continue to apply. | [Start page](../../tests/start-page.spec.ts) |
| Open the app without a model, follow a real project, search by title, filter tasks and mail, check a task link and keep using available sections while Calendar fails. | [Workbench](../../tests/workbench.spec.ts) |
| Check status changes, upcoming deadlines, local week boundaries, unique task ids, inaccessible sources and final approval counts with and without overflow. | [Activity](client/activity.test.ts) and [Workbench](../../tests/workbench.spec.ts) |
| Switch between local periods, select a day and project, follow a completed task and keep the next event visible. | [Workbench](../../tests/workbench.spec.ts) |
| Filter actual Drive files by kind, prioritize unread personal mail and count past the first 50 messages. | [Workbench](../../tests/workbench.spec.ts) |
| Two members land on their own work histories and groups. | [Start page](../../tests/start-page.spec.ts) |
| Handle a daylight saving transition and deduplicate linked project revisions. | [Activity](client/activity.test.ts) |
| Retain a reopened completion, exclude delegated and inaccessible records and verify HTTP and MCP agree. | [History](server/history.test.ts) and [Workbench](../../tests/workbench.spec.ts) |
| Open each section’s own creation control, add a task and create a file in an empty workspace. | [Workbench](../../tests/workbench.spec.ts) |
| Change retention in Admin, reject invalid choices, adjust the date picker and drill from a year into one month. Preserve the subscription replay period. | [Workbench](../../tests/workbench.spec.ts) and [event storage](../../platform/server-core/src/events/testing.ts) |
| Distinguish 200 from 200+ by final approval date, move reopened tasks out of outcomes and keep communication counts out of weekly and monthly drafts. | [Reports](client/activity.test.ts) and [secretary drafts](../../tests/agent.spec.ts) |
| With a configured assistant, pass text or a linked report to the secretary as an editable draft. | [Secretary handoff](../../tests/agent.spec.ts) |
| Workbench leads the Slack rail when installed and is omitted from More. | [Rail tests](../../interfaces/slack/arrange/navigation.test.ts) |
| The Google launcher ends with Workbench beside Admin or a full-width Workbench link for members. | [Launcher](../../tests/home.spec.ts) and [member access](../../tests/start-page.spec.ts) |
| Keep both language catalogs in sync. | [Messages](client/messages.test.ts) |
| Open management destinations in both packs, handle an empty list, and remove duties when a grant is revoked. | [Responsibilities](../../tests/management.spec.ts) |
