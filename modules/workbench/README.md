# Workbench

[Design](DESIGN.md) · [Acceptance](PLAN.md) · [Start page](../../docs/roadmap.md)

Workbench is an optional start page at `#/workbench`. An administrator can select it in Account → Start page for the organization or a group. Members can choose it in Settings when personal selection is allowed. Installing the module leaves current defaults and saved links intact.

The page opens on this week. Switch to today, this month, the previous week or month, a rolling period or a custom range. Admin → Server → Work activity retention sets the available history for each organization. The default is 90 days. The other choices are 30, 180 and 365 days. Only periods that fit appear as options. Select a month on a longer chart to inspect individual dates. The six personal metrics cover completed tasks, scheduled starts, file activity, incoming and outgoing mail, conversations posted in and approval actions. Choose a category, a date or a linked project to inspect the records behind the numbers. Incomplete sources show a lower bound or an unavailable value.

Open tasks, approval requests, upcoming events, running flows, groups and recent file shortcuts stay available when the period changes. Search finds titles in the loaded work. Each row opens its original item. Create work from its own section. An empty section names the action and a populated one keeps a compact control with the same accessible name. With a configured secretary, the inline prompt and report menu open the shared composer with an editable draft. Reports lead with verifiable outcomes, link supporting files separately and flag gaps for review.

| | |
| --- | --- |
| Requirements | HOME-001 to HOME-004, MOD-01, GLB-021 |
| Depends on | Core, client-core, server-core and intl |
| Today | The app and its start page registration are available. A card is omitted if the corresponding app is absent or disabled. |
