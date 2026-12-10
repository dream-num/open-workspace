# Forms interface (Google Forms parity)

Reference product: Google Forms (Material Design 3 / GM3), recorded on 2026-12-10 at 1440×900 (light & dark) and 390×844 (mobile compact).

## Layout & measured tokens

- **Home (`#/forms`)**:
  - ProductBar header (`64px` height) with centered pill search and launcher.
  - Template gallery band on `--ow-color-surface-container-low` (`max-width: 1080px`), 6 template cards (`minmax(156px, 1fr)`, `118px` preview height on desktop, 2-column `92px` grid at `390px`), each rendering a dedicated vector miniature preview matching its theme accent color.
  - Forms and Drive show the same 4:3 saved cover with the form title, theme and first two questions. Editing a question refreshes both open lists. See [file covers](covers.md).
  - Recent forms grid (`minmax(248px, 1fr)`) with an `8px` top accent stripe reflecting each form's own theme color, status/quiz pills, ICU-pluralized response count, and Open / Smart table / Delete actions.
- **Form workspace (`#/forms/:id`)**:
  - Sticky topbar with back button, form mark, title, status badge, live auto-save indicator (`All changes saved` / `Saving…`), Customize theme drawer button, Collaborators share button (opens unified Drive `ShareDialog` on `baseFileId` for co-editors & response viewers), Smart table link, Preview link, primary Publish pill button, and centered `Questions / Responses / Settings` tabs accented with `--fm-accent` (and lightened in dark mode to preserve hue contrast).
  - Centered `770px` form column accompanied by a sticky `50px`-wide floating action rail (`Add question`, `Add title & text`, `Add section`, `Suggest questions`), collapsing into a fixed bottom pill bar on compact viewports (`<= 720px`).
  - Right-side `300px` Theme Drawer providing instant live preview (and debounced auto-save) for accent color swatches, font style (`default` / `formal` / `playful`), and header image URL.
  - Borderless editable header title (`28px`) and description (`14px`); flush colored section tabs (`Section X of Y`); centered top 6-dot drag-and-drop handle (`drag_indicator`) on every question card supporting intra-section and cross-section drag reordering; active question cards accented by a `5px` inline-start rail; genuine Google Material Symbols (`star`, `thumb_up`, `favorite`) for Rating questions; `○` / `☐` / `1.` option markers; MD3 pill switches (`38×22px`) for `Required` and Settings toggles; and non-wrapping grid/copy controls.
- **Responses (`#/forms/:id/responses`)**:
  - Summary, Question, and Individual sub-tabs, with Material-palette SVG pie charts (with percentage slices and interactive legend) for single-choice/dropdown distributions, horizontal bar charts for multi-select/rating distributions, formatted chips, currency, star/thumb/heart ratings, clickable Drive file upload cards, grid distribution tables, and structured line-item tables (never raw JSON).
- **Publish & share dialog**:
  - `580px` max-width modal with sticky header, scrollable body, and sticky footer so expanding `Prefilled link` never clips action buttons; 6-audience respondent permissions (`organization`, `users`, `groups`, `org_roles`, `departments` with sub-departments, `public`), live `Accepting responses` toggle when published, direct `Manage editors & viewers` Drive collaborator share entrypoint, and non-wrapping link + Copy row with `Copied` feedback.
- **SmartTable bidirectional integration**:
  - Bound SmartTables (`#/file/:baseFileId`) display an `Open form` title-bar action (or `Create form` for unbound tables) and matching `Tools` menu entries.
