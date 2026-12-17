# Workbench and Projects

The two pages use the existing shell, app permission checks and semantic tokens. The supplied workspace examples guide their composition. These pages have no single Google product equivalent. See [the default client](README.md) for the shared frame references.

## Workbench

Select Workbench under Admin → Account → Start page. In the Slack pack the optional Workbench entry precedes Chat in the rail. Installing the entry leaves the configured landing route intact. The Google pack places the search box next to the app title. Slack hosts it in the top bar.

The Workbench icon is the Material Symbols dashboard. The supplied launcher reference shows a 356 px popover and a final row with a 28 px icon. Google places Workbench and Admin in two separate 56 px high pills. Each is 163 px wide with an 8 px gap showing the menu background. A single offered shortcut fills the 334 px row. Each pill centers its icon and label together with an 8 px gap and no chevron. The footer follows organization links and quick tools. Slack keeps pinned entries out of More.

At 1210 px wide the reference has a primary column and a narrower side column. The Google content area measured 1178 px with a divider 771 px from the left edge. In Slack the surrounding shell reserves a 70 px rail and 40 px bar. The desktop layout uses a 1.9 to 1 split, capped at 1256 px. At 740 px the side column stacks below the main column. The 390 px layout keeps the recent file strip scrollable.

At a 1330 px desktop width the personal header spans both columns. One summary strip holds six metrics. At 1330 px each is about 201 px wide, with 27 px values, 26 px icon backgrounds and a 1 px divider. The period picker defaults to the viewer’s calendar week. Select a metric or use the color key over the daily chart to filter the list. Select a date on the chart to inspect that day. Both packs limit the picker to the organization’s retention window. Beyond 31 dates, the chart groups by month and selecting a month opens the corresponding dates. Files offers a second filter by file kind. The daily stack area is 94 px high. Project shortcuts filter records by explicit links. Select the project title on a card to open the dashboard.

The main column shows work history, the optional secretary draft field, active projects and three Drive covers with file-kind fallbacks. The side column shows tasks and approvals, the next seven days, the selected period’s scheduled time, communication, active processes and groups. At 390 px six metrics occupy two rows of three, with 22 px values and no miniature graphs. Project shortcuts wrap. Slack scrolls its own sheet when the dashboard exceeds the viewport height. The feed retains its date and category controls. Search covers the loaded records on this page. App links lead to complete lists. There is no global creation strip. Section headers show a plus with a label when empty and a compact named control once populated. File, calendar and communication alternatives use the shared anchored menu.

## Projects

A 1120 px surface contains the project header and five primary tabs. More opens related projects, previous projects, retrospective and automation. The secondary section replaces the More label when selected. The six controls share the same 44 px border box, 20 px line height and centered contents. At 1210 px wide the measured top for all six was 213.69 px in Google and 230.69 px in Slack. At 560 px and below the controls wrap into two rows of three.

The summary strip reports task completion, pending approvals, linked communications and participants. Dismissed tasks are excluded. Partial totals carry a warning. The main column prioritizes outstanding checks, follow-up, events, materials and recently linked items. The side column shows members, collaboration links, available historical references, reports and reminders. The two columns stack at 860 px.

Progress has one schedule picker. The default choice links an event or recurring series. The second choice follows a whole readable calendar, including new events. The project schedule deduplicates occurrences before rendering the overview, calendar and Gantt views.
