# Slack pack shell & layout templates (measured 2026-12-13)

Measured on `app.slack.com` at `1440×900` and `1024×768`, plus responsive phone breakpoint `390×844`.

## Outer `AppShell` geometry

| Region | Measured value | Notes |
| --- | --- | --- |
| Full-width top bar (`.ow-slack-bar`) | **`40px`** height (`--ow-frame-top: 40px`) | Full viewport width across all `workspace` and `file` routes; tinted by `--ow-color-chrome` / `--ow-color-on-chrome`. |
| Centered search box | **`28px`** height, max **`643px`** at `1440px` (`427px` at `1024px`) | Hosts the active page's `barSearch` region; translucent pill on chrome (`border-radius: 6px`). |
| Top-bar actions (`panels`, `status`, `admin`, `help`) | **`28×28px`** triggers, `8px` spacing | Placed inline-end of centered search (`8px` from right edge); `Admin` icon appears here only for administrators (omitted from rail and `More`); `help` (`?`) anchored furthest end. |
| Left navigation rail (`.ow-slack-rail`) | **`70px`** width (`--ow-frame-start: 70px`) | Scrollable vertical hub rail (`overflow-y: auto` with custom `4px` translucent pill scrollbar on hover so Windows and macOS both stay sleek) led by Workspace Agent (`copilot`, Slackbot slot), Chat Home (`chat`, default landing on bare `/`), Files (`drive`, covering Office docs and staying highlighted when viewing any Office product home such as `#/sheet` or `#/doc`), Mail, Calendar (+ built-in Tasks), Meet, Flows, Forms, Sites, and Contacts; collapsible in `file` mode with device-local persistence. Hovering (or right-clicking) any rail hub opens a `264px` contextual flyout (`.ow-slack-flyout`) flush right of the rail with quick **Create new** actions, live **Recent files / Recent conversations**, and one-click **Unpin from sidebar**. |
| Rail workspace badge | **`36×36px`**, `8px` radius | Displays organization brand mark or workspace mark at top of rail, linking to Slack Home (`#/chat`). |
| Rail navigation items | **`52×56px`** (`52×68px` two-line) with **`36×36px`** icon tile (`8px` radius) | Uses `railIconStyle: "monochrome"` so icons maintain >= 4.5:1 contrast across every chrome palette; single-line labels with ellipsis and tooltip on overflow. |
| Sidebar header action (`.ow-slack-side-action`) | **`28×28px`** monochrome trigger inside the `49px` sidebar header | Driven declaratively by `capabilities.sidebarActionStyle = "header"` and `PageSurface`'s `sidebarAction` slot; replaces Google-style Material FABs across Drive, Chat, Calendar, Tasks, Mail, Flows, Contacts, Approvals, and Decisions without branching on pack names. Popovers opened from this slot inherit crisp Light/Dark surface tokens rather than dark sidebar tokens, and sidebar active nav items use `6px` rounded rectangles (`--ow-radius-sm`) with full-width rows in Meet and monochrome high-contrast icons in personal Account pages. |
| Drive sidebar product homes | Flush below `Home / Shared drives / My files` | Arranged via `arrangeNavigation("files", ...)` to surface installed Office product homes (`Docs`, `Smart Docs`, `Sheets`, `Slides`, `Smart Tables`, `Whiteboard`, `PDF`) inside Slack's Drive sidebar while Google excludes `type === "app"` entries to preserve its baseline. |
| Rail footer (`.ow-slack-rail-foot`) | Two fixed **`36×36px`** controls (`···` More overflow launcher and `account` avatar) with `8px` gap | Anchored permanently to the bottom of the `70px` rail beneath a hairline divider (`14%` chrome ink); everything above scrolls smoothly. All popovers open to the **right** of the `70px` rail (`side="right"`, `align="end"`, `4px` gap outside the rail) without obscuring the rail. Personal theme (Light/Dark/System) and color palette controls live inside the `account` popover rather than adding extra chrome buttons. `···` More renders a compact `276px` single-column list of unpinned overflow workspace apps (each with a one-click **Pin to sidebar** toggle) plus a **Pinned to sidebar** section (with **Unpin** and **Reset** controls), persisted per pack in `workspace.interface.layout`. |
| Outer chrome gutter | **`4px`** inline-end and block-end (`padding: 0 4px 4px 0`) | Creates the characteristic dark/tinted chrome frame surrounding the rounded workspace sheet. |
| Sidebar-to-content seam | **`0px`** flush seam | Translucent `--ow-color-chrome-container` sidebar sits flush against the `6px`-rounded `--ow-color-content` (`#f8f8f8` in Light, with `#ffffff` cards) content sheet; Office editors (`S4`), Chat streams, and Copilot aside keep pure `--ow-color-surface` (`#ffffff`). |
| Global `aside` (`PanelHost`, e.g. Copilot) | Separate **`6px`-rounded** card with **`4px` chrome gap** | Width controlled via `--ow-aside-width` scoped to `.ow-app` (zero `:root` recalc during resize). Inner page panes (Chat Thread, Contact Profile) split inside the white sheet with a `1px` hairline divider instead. |

## Four canonical page templates (`S1`–`S4`)

| Template | Structure | Corner radii | Primary consumers |
| --- | --- | --- | --- |
| **S1** Standard Sidebar + Sheet | `70px` rail + `240–260px` sidebar (`49px` header) flush (`0px`) against content sheet (`49px` header ± `38px` tabs) | Outer shell `6px`; inner seam `0px` | Chat, Drive, Office/Media/Sites homes, Meet lobby, Contacts, Calendar, Admin, Decisions, Flows, Account pages |
| **S2** Wide Master-Detail | `70px` rail + `340–360px` preview sidebar + detail sheet | Same as S1 | Chat DMs, Mail wide inbox |
| **S3** No-Sidebar Full-Width (`--no-sidebar`) | `70px` rail + full-width sheet (`sidebar` omitted) | All 4 corners `6px` (`4px` chrome gutter on end/bottom) | Notifications (Activity), Groups, Approvals (tab-driven), Company Home, Forms Home, Requests |
| **S4** File / Task Sheet (`mode="file"`) | `40px` bar + collapsible `70px` rail + full-width `6px`-rounded sheet; outer shell owns `panels` and `account` (`fileFrameOwnsWorkspacePlaces: false`) | All 4 corners `6px` | Office editors (Docs/Sheets/Slides/Bases/Boards/PDF), Drive viewer, Image editor, Sites editor, Forms builder, Flow/Skill files, Meet green room, Admin full-page tasks |

## Responsive rules

- **Narrow desktop (`1024px–1280px`):** Rail remains `70px`; standard sidebar narrows cleanly from `260px` to `228px`; if an inner secondary pane (Thread) opens alongside a wide sidebar, primary collapses gracefully with a back trigger.
- **Phone (`<= 767px`, verified at `390×844`):** Persistent `70px` rail collapses into a top-bar menu drawer (`.ow-slack-drawer`), `--ow-frame-start: 0px`, chrome gutter drops to `0px`, and the content sheet fills the full viewport width cleanly.
- **`immersive` & `outside` modes:** Full-screen Meet calls (`mode="immersive"`), published Sites, Sign-in, Forms Respond, and Help Centre (`mode="outside"`) render zero Slack bar or rail chrome.
- **`@media print`:** Top bar, rail, sidebar, and `aside` hide completely so printed documents render clean white paper.
