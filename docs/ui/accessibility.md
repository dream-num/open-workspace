# Accessibility (WCAG 2.2 Level AA)

How Open Workspace meets WCAG 2.2 Level AA across its applications ([A11Y-001 to A11Y-003, A11Y-AT-01](../requirements-business-plus.md#accessibility-bp47)), how that is verified automatically, and what the embedded Univer 1.6.0 canvas editors cannot expose to assistive technology yet.

## Automated verification

Accessibility is checked at two levels:

1. **Static design-token contrast (`pnpm check`).** [interfaces/tools/tokens.mjs](../../interfaces/tools/tokens.mjs) checks 41 foreground/background color pairs against the WCAG 2.2 SC 1.4.3 relative-luminance formula at ≥ 4.5:1 in both light and dark contexts.
2. **End-to-end WCAG 2.2 AA scans (`tests/accessibility.spec.ts`).** Playwright runs `@axe-core/playwright` (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`) against the production build in both light and dark themes across:
   - Drive (`/#/`, `/#/files`)
   - Product home pages (`/#/doc`, `/#/sheet`) and the Docs editor shell (excluding `.univer-mount`; see below)
   - Calendar week and month views (`/#/calendar/week/2026-11-20`, `/#/calendar/month/2026-11-01`)
   - Tasks (`/#/calendar/tasks`)
   - Chat (`/#/chat`)
   - Meet (`/#/meet`)
   - Contacts (`/#/contacts`)
   - Mail (`/#/mail`)
   - Sites (`/#/sites`)
   - Flows (`/#/flows`)
   - Copilot (`/#/copilot`)
   - Settings (`/#/settings`)
   - Admin (`/#/admin`, `/#/admin/p/organization.users`, `/#/admin/p/console.apps`, `/#/admin/p/console.audit`)

The same suite exercises keyboard navigation, visible focus indicators, modal dialog focus and `Escape` dismissal (Drive New folder, Contacts Create contact, Calendar Create event), Apps launcher keyboard open/close, editor menu bar arrow-key navigation, and `prefers-reduced-motion: reduce`.

## Keyboard navigation and shortcuts

Every workspace shell control, navigation link, toolbar button, menu, disclosure, and dialog is reachable and operable by keyboard alone:

| Scope | Shortcut / Keys | Behavior |
| --- | --- | --- |
| Drive & product homes | `Cmd+K` / `Ctrl+K` (or `/` on product homes) | Moves focus to the search box |
| Global navigation & dialogs | `Tab`, `Shift+Tab`, `Enter`, `Space` | Moves across controls with visible focus rings and activates buttons, links, switches, and checkboxes |
| Dialogs, drawers, popovers, person cards | `Escape` | Closes the active layer without trapping focus |
| Apps launcher & menus | `Enter` / `Space` to open, `Tab` / arrow keys to move, `Escape` to close | Navigates apps and returns focus cleanly |
| Person & group cards (`.pc-trigger`) | `Tab` to focus (opens card), `Enter` / `Space` to toggle, `Escape` to close | Keyboard-reachable trigger with `role="button"` and `aria-haspopup="dialog"` |
| Calendar time grid | `Tab` onto the scrollable schedule grid (`.cal-scroll`), `ArrowUp` / `ArrowDown` / `PageUp` / `PageDown` | Scrolls the 24-hour grid from the keyboard |
| Editor shell menu bar | `ArrowLeft` / `ArrowRight` across menus, `ArrowDown` / `ArrowUp` inside menus, `Enter` to activate, `Escape` to close | Full ARIA menubar/menu navigation via Base UI |
| Editor shell menu search | `Alt+/` | Focuses the "Menus" command search combobox; arrow keys select, `Enter` runs, `Escape` restores focus |
| Editor shell menus toggle | `Ctrl+Shift+F` | Hides or shows the title and menu bars while keeping the toolbar |

Editing shortcuts inside an open document, spreadsheet, or presentation (`Cmd/Ctrl+B`, `Cmd/Ctrl+Z`, cell navigation, etc.) belong to the Univer SDK.

## Landmarks and ARIA structure

- **Document metadata:** `<html lang="...">` tracks the active interface locale (`en-US`, `zh-CN`, and supported locales) and `document.title` updates per route and open file.
- **Landmarks:** Pages provide top-level header (`<header>`), navigation (`<nav aria-label="...">`), search (`role="search"`), and main content (`<main>`) landmarks so screen-reader users can jump directly between sections.
- **Headings:** Each view maintains a clean heading hierarchy starting from a single `<h1>`.
- **Calendar grids:** Both week/day (`TimeGrid`) and month (`MonthGrid`) views expose a complete ARIA grid hierarchy (`role="grid"` → `role="rowgroup"` / `role="row"` → `role="rowheader"` / `role="columnheader"` / `role="gridcell"`), with all-day events as a labeled row and busy overlays marked with `role="note"`.
- **Dialogs and popovers:** Built on `@base-ui/react` (`platform/client-core/src/overlays/index.tsx`), providing `role="dialog"`, `aria-labelledby`, backdrop dismissal, and `Escape` handling.
- **Live regions:** Save states, loading notices, and confirmations use `role="status"`; validation and request failures use `role="alert"`.

## Focus management, contrast, motion, and target size

- **Visible focus:** Interactive controls retain visible `:focus-visible` outlines (`2px solid var(--ow-color-primary)`) or GM3 inset focus rings (`interfaces/google/skin/controls.css`, `people.css`, `calendar.css`).
- **Editor focus restoration:** `useEditorFocus` ([focus.ts](../../platform/client-core/src/ui/focus.ts)) records what had focus before a menu or toolbar interaction and restores it when a menu closes via `Escape`, item selection, or outside click.
- **Contrast (WCAG 2.2 SC 1.4.3):** All 41 semantic text/surface pairs meet ≥ 4.5:1 in light and dark themes. Interactive planned links in Admin navigation, cards, and tables use `--ow-color-on-surface-muted` (6.05:1 light, 9.44:1 dark on `surface`) rather than disabled ink so active links remain readable.
- **Target size (WCAG 2.2 SC 2.5.8):** Controls meet at least 24×24 CSS px. In the editor toolbar, split-button dropdown arrows (`.ow-tool.ow-split-arrow` for Bulleted list and Numbered list options) are 24 px wide (`--ow-control-height-24`) rather than Google's 12 px, keeping every adjacent toolbar control at or above the 24 px minimum target size.
- **Reduced motion and forced colors:** `@media (prefers-reduced-motion: reduce)` disables transitions and animations on form controls (`controls.css`), drawers (`home.css`), setup flows (`setup.css`), and Copilot spinners/avatars (`copilot.css`, `face.tsx`). `@media (forced-colors: active)` restores native system appearances on checkboxes, radios, and selects (`controls.css`).

## Screen-reader behavior

- Icon-only buttons supply localized `aria-label` attributes; decorative icons carry `aria-hidden`.
- Controls with visible text satisfy WCAG 2.1 SC 2.5.3 (Label in Name): visible button/link labels (including the language switcher `.ph-language`, Flows template actions, Calendar first-of-month date buttons, and Product Home card titles) appear in their accessible names. Drive file cards (`.dr-card[role="gridcell"]`) expose their visible filename as `aria-label` and connect their activity footer via `aria-describedby`, verified directly in `tests/accessibility.spec.ts`.
- Visually hidden labels use `.sr-only` ([base.css](../../platform/client-core/src/base.css)).
- User-authored names and file titles are wrapped in `<bdi>` (`UserText`) so mixed LTR/RTL strings do not reorder surrounding prose.
- Toggle buttons expose `aria-pressed`, menus and popovers expose `aria-expanded` / `aria-haspopup`, and active navigation links expose `aria-current="page"` (or `aria-current="date"` on today's date in Calendar).

## Univer 1.6.0 editor canvas limitations

Open Workspace embeds Univer 1.6.0 inside `.univer-mount` for Docs, Smart Docs, Sheets, Slides, Smart Tables (Base), Whiteboard (Board), and PDF. Consistent with [docs/ui/README.md](README.md#the-interface-layer), Open Workspace does not override Univer's internal canvas rendering or fake assistive-technology semantics that the SDK does not back.

What Univer 1.6.0 cannot yet expose to assistive technology inside `.univer-mount`:

| Area | Current Univer 1.6.0 behavior | Mitigation in Open Workspace |
| --- | --- | --- |
| Document, sheet, slide, and PDF content | Rendered onto HTML5 `<canvas>` bitmaps rather than semantic DOM nodes; screen readers cannot browse paragraphs, cell grids, slide elements, or canvas selection directly | The surrounding editor shell (title bar, rename input, save status, menu bar, toolbar, menu search, and dialogs) is fully semantic, keyboard-operable, and audited by Axe; structured document/sheet/slide reading and editing are also exposed through HTTP, MCP, and CLI capabilities |
| Canvas focus and caret announcements | Editing occurs through Univer's hidden input bridge and canvas-drawn selection/caret; assistive technology does not receive rich cell coordinates, formula results, or paragraph structure announcements | Toolbar controls reflect active formatting state via `aria-pressed` and accessible combobox values; menu actions return focus to the editor via `useEditorFocus` |
| SDK-internal panels and popups | Formula bar, context menus, chart/pivot sidebars, Base views, and Board canvas toolbars are rendered by `@univerjs/ui` / `@univerjs-pro/*` inside `.univer-mount` and are not guaranteed WCAG 2.2 AA compliant | Explicitly excluded via `.exclude(".univer-mount")` in `tests/accessibility.spec.ts` so regressions in Open Workspace's own UI are never masked by upstream SDK findings |
| Forced colors & text-only zoom inside canvas | High-contrast OS themes and CSS text-only zoom do not reflow canvas-drawn content | Open Workspace passes theme ramps to Univer (`themeFromTokens`) for light and dark themes and supports shell zoom controls (`View › Zoom` / toolbar zoom) |
