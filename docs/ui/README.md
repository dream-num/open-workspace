# The default client

What the default suite does for a person and how its interface is built: Drive, the home pages and the seven editors. The platform under it is described in [architecture.md](../architecture.md); this folder is about the client that ships by default, which follows Google Workspace. It is the reference of the interface pack `google`; how an interface is exchanged for another is in [design/interface.md](../design/interface.md).

| Reference | Covers |
| --- | --- |
| [drive.md](drive.md) | Drive layout, uploads, Office files and shared drives |
| [Workbench and Projects](workbench.md) | The configurable start page, project overview and navigation |
| [home.md](home.md) | The home page each product has |
| [Google icon palette](google-icon-palette.md) | Action marks, native apps, uploaded file families and their light and dark colors in the Google skin |
| [editor.md](editor.md) | The editor shell: title bar, menus, toolbar |
| [covers.md](covers.md) | The picture of a file's first page on its card |
| [menus/](menus/) | Each product's menus, entry by entry, against Google's |
| [references.md](references.md) | Which Google product each part follows, and how a screen is replicated |
| [sign-in.md](sign-in.md) | The sign-in page against Google's |
| [admin.md](admin.md) | The Admin console against Google's, measured in Business Plus on 2026-11-23 |
| [ontology-graph.md](ontology-graph.md) | Interactive knowledge ontology graph view in Admin › Apps › Knowledge (source swimlanes, version filter, draft/suggested nodes) |
| [notifications.md](notifications.md) | The bell in every header, its panel, desktop notifications, and the Notifications page with its settings |
| [settings.md](settings.md) | The personal and administrative Language and region settings |
| [accessibility.md](accessibility.md) | WCAG 2.2 Level AA compliance, keyboard shortcuts, landmarks, focus, contrast, and Univer 1.6.0 canvas limitations |
| [voice-input.md](voice-input.md) | The shared voice input against Voice typing in Google Docs and the recording menu of Google Chat |
| [mail.md](mail.md), [calendar.md](calendar.md), [chat.md](chat.md), [meet.md](meet.md), [contacts.md](contacts.md), [sites.md](sites.md), [copilot.md](copilot.md) | Google's layout and measured references followed by the built Mail, Calendar, Chat, Meet, Contacts, Sites and Copilot apps |
| [groups.md](groups.md) | Google Groups reference followed by Groups for Business (BP25): the `#/groups` app, distribution lists, discussions, collaborative inboxes, and Admin › Directory › Groups & Target audiences |
| [slack/](slack/README.md) | Written design measures and multi-palette reference for the standalone Slack interface pack (`interfaces/slack`, U9, [decision 0107](../decisions/0107-interface-packs-slack-and-organization-choice.md)) |
| [media.md](media.md) | Layout reference for planned image and video editors (not built yet) |

## What it follows

| Part | Follows |
| --- | --- |
| Drive files, previews of uploads and shared drives | Google Drive |
| Docs, Sheets, Slides | Google Docs, Sheets, Slides |
| Smart Docs | The pageless format of Google Docs, as a product of its own: the SDK's modern document, one continuous page written in blocks |
| Smart Tables (the SDK's Base), Whiteboard (Board), PDF | Nothing at Google. They follow the common layout of such products and the SDK's own interface |

Out of scope for the default client: Apps Script and add-ons, editing on phones (navigation works on a narrow screen), and editing abilities the SDK does not have, which are handled by the menu rule below.

## Pages

| Address | Page | Holds |
| --- | --- | --- |
| `#/` | Configured start page | Personal, group or organization preference and the interface pack fallback |
| `#/workbench` | Workbench | The viewer’s work across enabled apps |
| `#/files`, `#/folder/:id` | My files, a folder | The files and folders at this level, a breadcrumb, file actions, list or grid |
| `#/shared-drives`, `#/project/:id` | Shared drives, a shared drive | Team containers in Drive |
| `#/projects`, `#/projects/p/:id` | Projects, a project | Project list and overview with linked work, people and approvals |
| `#/recent`, `#/starred`, `#/trash`, `#/storage` | Recent, Starred, Trash, Storage | Visits grouped by date; starred files; restoring and deleting for good; uploads by size |
| `#/doc`, `#/smartdoc`, `#/sheet`, `#/slide`, `#/base`, `#/board`, `#/pdf` | A product's home | Search, a drawer, the template strip, recent files as grid or list, owner filter, sort, file picker |
| `#/file/:id` | An editor, or Drive's viewer | An editor's file loads its editor. An upload opens in the viewer. A link to nothing says so and offers a way back |

The desktop shows the side column, the menu bar and the whole toolbar; Cmd/Ctrl+K focuses search. A narrow screen folds the side column away and keeps search, New and navigation; an editor's menus and toolbar scroll sideways. Editing and core workspace journeys are qualified across the four supported desktop browsers below (BP39, `tests/browser-compat.spec.ts`), and navigation also on a narrow screen.

## Supported desktop browsers

Matches [Google Workspace's supported desktop browsers](https://knowledge.workspace.google.com/admin/support/troubleshooting/supported-browsers-for-google-workspace) (BRW-001 to BRW-002, BRW-AT-01). Run locally with `pnpm test:e2e:browsers` or `pnpm test:e2e --project=<browser>` (or `WORKSPACE_E2E_BROWSER=chrome|msedge|firefox|webkit|all`), and in CI via `.github/workflows/browser-compat.yml`:

| Browser | Engine | Playwright project | CI runner | Notes |
| --- | --- | --- | --- | --- |
| Google Chrome | Chromium (Blink) | `chrome` (default) | `ubuntu-latest` | Default `pnpm test:e2e` browser; progressive `appearance: base-select` popups |
| Microsoft Edge | Chromium (Blink) | `msedge` | `ubuntu-latest` | Full Chromium/Blink parity (`channel: "msedge"`) |
| Mozilla Firefox | Gecko | `firefox` | `ubuntu-latest` | Uses styled `conic-gradient` `<select>` fallback and standard CSS masks/logical properties |
| Apple Safari | WebKit | `webkit` | `macos-latest` | Uses styled `conic-gradient` `<select>` fallback and standard CSS masks/logical properties |

Known upstream SDK notes (Univer 1.6.0): `@univerjs/ui` (`DesktopBeforeCloseService`) registers a legacy `window` `unload` listener, and `@univerjs/network` (`univer.network.socket.service`) calls `WebSocket.send` during editor teardown without guarding `readyState`; on Chromium 140+ (Chrome and Edge) these emit console messages without affecting editor functionality or persistence.

## Files

- **Creating and uploading.** A file made inside a folder or project lands there; one made from Drive's home or a product's home lands at the top. An upload is kept as it arrived, with its name, type and size, and a picture gets a thumbnail.
- **Office files.** An uploaded `.xlsx`, `.docx`, `.pptx` or `.pdf` is kept as it is by default. "Open with" makes a converted editor's file next to it. With "Convert uploads" on, Word, Excel and PowerPoint files become editor's files at upload. The server converts in both cases.
- **Finding.** Search matches names: across kinds in Drive, within one kind on a product's home. There are a type filter, sorting by name or activity, and list and grid. The view is remembered in the browser.
- **Organizing.** Rename, move, star. A file keeps its id through both. A move checks that the destination exists and refuses to put a folder into itself or below itself. A project stays at the top.
- **Recent.** A visit is recorded when an editor or the viewer has loaded the file. Recent is ordered by visit; when the content changed is recorded separately.
- **Trash.** A folder in Trash hides what is inside it. Restoring brings it back. Deleting for good asks first, and removes the entry and the content.
- **Feedback.** An empty folder, a search without results, an unavailable file and a failed save each say what happened. Success is shown after storage has confirmed.

### Navigation feedback

When navigation waits for an app or file view to load, the workspace keeps the current page in place. After 250 ms a 2 px indeterminate bar appears at the top edge without moving the header. The bar follows the reading direction, stays still with reduced motion and fades out over the pack's short duration. It uses the primary color on the page and the foreground color of the Slack top bar where present. These are workspace design choices for both packs. The bar covers route loading only. Editors report their own initialization and save states.

A waiting panel, preview or editor canvas uses the shared [LoadingBar](../../platform/client-core/src/ui/LoadingBar.tsx) at its top edge. The 3 px color band appears after 180 ms, stretches as it accelerates and narrows as it exits. It follows the reading direction. With reduced motion it stays still. A localized progress label identifies the operation to assistive technology. The bar takes no space from the content and disappears as soon as the content is ready or an error takes its place.

Use the same bar when data or code is pending inside a page, including dialogs and attachments. Place it immediately below persistent controls. Use `placement="overlay"` inside a positioned stage, `placement="list"` for an empty list that needs placeholder rows, and `placement="dialog"` only while waiting for the dialog itself to mount. The floating indicator leaves focus on the opener. [PreviewMedia](../../platform/client-core/src/ui/PreviewMedia.tsx) tracks a native attachment through image or PDF load, media metadata, or failure.

In [Admin](../../tests/admin.spec.ts), keep the navigation and search field available while the selected page or its data loads. Wait for a successful response before displaying an empty list. Remove the indicator when a request fails so the error and retry controls stand on their own.

Keep existing content readable during refresh. Background preloads, decorative images and idle toolbar controls do not start page indicators. Buttons retain their own busy states and transfers keep measurable progress and recovery instructions. Test slow and failed requests, dismissal and focus return through the [Drive](../../tests/drive-search.spec.ts), [Chat](../../tests/chat-media.spec.ts) and [Mail](../../tests/mail.spec.ts) entry points.

The Apps menu keeps its artwork between openings on the same page. Closing it returns keyboard focus and suspends its subscriptions. Reopening refreshes optional entries and counts. See [the navigation tests](../../tests/workspace-navigation.spec.ts).

In Google Drive on 2026-12-14 at 1920 × 945, the Apps button measured 40 × 40 px. Its outer menu frame measured 370 × 570 px, collapsed to zero height on close and returned to the same size on reopen. Open Workspace keeps the 40 px button and uses its own grouped menu layout. At 1440 × 900 in Chrome, reopening that menu issued no additional product SVG requests in either pack.

In the same Drive reference, the frame declared a 300 ms height transition. Hovering the 88 × 88 px Gmail link changed its background to `#f0f4f9` with a 0 s transition. Its position stayed fixed and it had no shadow.

Workspace popovers fade as a whole using the pack's short duration (150 ms in Google, 120 ms in Slack). Closing takes half that time. Reduced motion skips both fades. A pointer moving across menu items, or a wheel moving them under a stationary pointer, gets an immediate highlight in the pack's hover color.

In Apps and Account, the personal agent rests on its saved picture. Moving the pointer over the picture starts the animation. Scrolling, leaving or closing the menu stops it. Touch, reduced motion and a suspended agent keep the picture still. The assistant and task views keep their existing motion. This is specific to Open Workspace.

In Chrome on 2026-12-15 at 1440 × 455, the launcher mark measured 40 px in the Google grid and 20 px in Slack's pinned section. Both account menus used 20 px. All four placements share the same 96 px image. The Google account arrows and Slack pin controls use color for hover feedback so the row can stay in place.

## Editors

The seven editors share a title bar (product icon, file name, star, move, save state; version history, comments, Share and the account picture on the right), a menu bar and a toolbar. Format commands act on the selection and controls show its state. An action that is unavailable says why.

| Product | Works | Missing |
| --- | --- | --- |
| Sheets | Excel, CSV and TSV import and export, cell editing and formulas, sort, filter, data validation, conditional formatting, find and replace, links, images, comments, notes, tables, charts, pivot tables, sparklines, row and column groups, shapes, slicers, protected ranges, named ranges, alternating colors, print | Collaboration and version history. Border line styles |
| Docs | Paged documents. Word import and export, paragraph styles, lists, tables, images, links, shapes, charts, LaTeX formulas, calculated formulas, callouts, code blocks, quotes, content controls, table of contents, footnotes and endnotes, breaks, headers and footers, page setup, comments, find and replace, word count, print | Collaboration and version history |
| Smart Docs | Pageless documents with the same editor and menus as Docs, showing only what does not need pages, plus columns. A Word file can be imported as a smart doc | Table of contents, footnotes, breaks, headers and footers and page setup need pages and are not offered |
| Slides | Layouts, text boxes, shapes, images, tables, charts, themes, backgrounds, transitions, speaker notes, comments, aligning, distributing, rotating, flipping and ordering objects, duplicating and deleting slides, slideshow, print, PowerPoint import and export | Collaboration and version history. Presenter view, SmartArt, line spacing |
| Smart Tables | The SDK's Base interface: tables, views, fields, filter, group, sort, dashboards. The application adds the title bar, menus, comments and watermark, and Excel and CSV import and export | Version history. The SDK has no print |
| Whiteboard | The SDK's Board interface: shapes and text, mind maps, tables, charts, ink. The application adds the title bar, menus, comments and print, and export to PNG, JPEG and PowerPoint (the current page) | Version history. The SDK imports no Office files. The asset library needs assets from the application |
| PDF | A new blank PDF; text boxes, paragraphs, lists, tables, rules, images and pages; annotation tools (highlight, underline, strikethrough, freehand); properties; zoom; print. An existing PDF can be edited after the server imports it | The SDK has no comments or version history for PDF |

Import and export of Office and PDF files need the workspace server.

Docs and Smart Docs are two products because the SDK's switch between the paged and the pageless format drops headers, footers and other paged content. Footnotes, breaks and headers exist only in Docs; columns only in Smart Docs.

## The menu rule

The structure, order, names and shortcuts of the menu bar are those of the Google product. Every entry gets one of three verdicts, recorded per product in [menus/](menus/) before it is built.

| Verdict | When | In the interface |
| --- | --- | --- |
| Available | The installed SDK has a public command or Facade method for it and the plugin it needs is registered | Shown, does the real thing, follows the selection |
| Disabled | Google has it there and the SDK cannot do it, or it waits for something not delivered yet, such as sharing or version history | Shown, cannot be chosen, says why on hover |
| Absent | Something of Google's own that has nothing to do with this product: add-ons, Apps Script, sending by email | Takes no place |

Two more labels appear in the tables: **Added** is an entry Google does not have, and **Adapted** is an entry kept in Google's place that does something different here.

"Available" is established from the installed package's type declarations and from what is registered at run time, not from memory. A Facade method existing does not mean its plugin is registered, so the tables record the command id and the plugin.

| Product | Menus |
| --- | --- |
| Docs | File, Edit, View, Insert, Format, Tools, Help |
| Sheets | File, Edit, View, Insert, Format, Data, Tools, Help |
| Slides | File, Edit, View, Insert, Format, Slide, Arrange, Tools, Help |
| PDF | File, Edit, View, Insert, Arrange, Tools, Help |
| Smart Tables | File, Edit, View, Help; the rest stays in the SDK's interface |
| Whiteboard | File, Edit, View, Insert, Help; the rest stays in the SDK's canvas toolbar |

## How the SDK is put together

Every `@univerjs/*`, `@univerjs-pro/*` and `@univer-cli/*` package is pinned to one exact version. The composition follows Univer's [all-unit example](https://github.com/dream-num/univer-collaboration-examples/tree/52d0b5b/examples/all-unit).

| Product | Composition |
| --- | --- |
| Sheets, Docs | Presets: the core preset with the SDK's own header and toolbar turned off, feature presets, and the Pro advanced preset. Plugins without a preset are added through `createUniver`'s `plugins` |
| Slides, Smart Tables, Whiteboard, PDF | Plugins registered one by one |

Things that are easy to get wrong:

- In plugin mode four things are independent and all needed: registering the plugin, importing its `/facade` for the side effect, its styles, and its locale. `UniverLicensePlugin` is registered before any Pro plugin.
- Many commands are not exported. Menus call them by id and check at run time that they are registered.
- Feature plugins register commands late, after rendering or when the editor becomes steady. Menus are generated again at each lifecycle stage, or such entries would be judged unavailable.
- A new document is paged. The SDK's default is pageless, so the application starts Docs from a paged empty snapshot.
- Sources, in order of trust: the installed type declarations, docs.univer.ai, the examples repository's main branch, package READMEs.

## The interface layer

The application has its own interface layer with the job `@univerjs/ui` has, and Univer keeps the canvas, the editing model and its own product panels. **Univer's own interface is left as it is and its styles are not overridden**: the canvas, the formula bar, cell and text editors, the SDK's panels and popups, Base's views and fields, Board's canvas toolbar. `UniverUIPlugin` is still registered, because the products' interface plugins need its services; its header, toolbar and footer are turned off per product.

| Part | Job |
| --- | --- |
| Editor shell | Title bar, menu bar, toolbar, content and status, for all seven products |
| Menu definitions | One per product, as data in Google's structure: place, name, command id, shortcut, verdict ([menu.ts](../../platform/client-core/src/ui/menu.ts)). An entry can change its label with the state (`labelFor`) or disable itself with a reason (`blocked`) |
| Command and state bridge | Checks with `hasCommand` that a command is registered; shows the selection's format from the SDK's state streams, or from the Facade where there is none |
| Menus and toolbar | Submenus, separators, checks, shortcut hints, reasons on disabled entries; fully usable from the keyboard |
| Layers | The application's own actions (rename, move, import, export) use its own dialogs |
| Shortcuts | Only the shell's own. Editing shortcuts are the SDK's |
| Language | English and Chinese for the application's texts, switching the SDK's language with them. The browser's language is the default; the choice is remembered. The SDK's Chinese loads with an editor |

Styles are plain CSS with an `ow-` class prefix. Univer's classes start with `univer-` and its variables with `--univer-tw-`. The shell and product home pages read their colors, typography, radii and control heights from the default interface's [token set](../../interfaces/google/tokens/). The editor stylesheet reads the default pack's surface, text, state and elevation tokens directly. The toast and error banner use foreground and background pairs from the active theme.

Toolbar behavior: a click on a format button keeps the canvas selection; focus is visible when the keyboard enters the toolbar, and editing continues afterwards. Buttons are pressed, not pressed or disabled, from the actual editing context; Sheets shows the active cell and does not scan the selection.

## Tokens

The light context starts with the existing shell and home values, including the 64px product bar, 48px search frame, 46px search field, 40px dialog action and 28px dialog radius. The page ships Google Sans and Roboto as subsetted variable fonts. Text outside an installed face's Unicode range falls back to the next family. [Font packages and licenses](../licenses.md)

See [Text and background colors across packs](accessibility.md#text-and-background-colors-across-packs) for the required color pairs, cascade order and regression checks.

The dark context is selected with `data-theme="dark"` on the document element. The generated styles and the contrast checker use the same resolved token values. The text roles for panels, action buttons, selected states, errors and inverse surfaces must meet 4.5:1 in both contexts.

### Material Design 3 form controls and tokens (2026-12-05)

Compared against signed-in Google Workspace (`drive.google.com` Business Plus, Chrome 1440×900 light and dark themes) and rolled out across the `google` interface pack and module stylesheets:

| Part | Measured / specified GM3 standard | Implementation |
| --- | --- | --- |
| Surface container ladder | Five tonal steps (`#ffffff`, `#f8fafd`, `#e9eef6`, `#e9eef6`, `#dde3ea` light; `#0e0e0e`, `#1b1b1b`, `#35363a`, `#282a2c`, `#333537` dark) plus semantic `secondary`, `success`, `warning`, `tertiary`, `on-error`, `focus-ring`, `avatar.0..7` and `scrollbar-thumb` roles, and semantic corner aliases (`radius.{xs,sm,md,lg,xl,full}`) | `interfaces/google/tokens/{shared,light,dark}.tokens.json`; 45 foreground/background pairs verified at ≥ 4.5:1 in light and dark by `interfaces/tools/tokens.mjs` |
| Motion | Short 150ms / medium 250ms / long 350ms transitions with Material standard easing `cubic-bezier(0.2, 0, 0, 1)` and decelerate easing `cubic-bezier(0, 0, 0, 1)` | `--ow-motion-duration-{short,medium,long}`, `--ow-motion-easing`, `--ow-motion-easing-decelerate` |
| Outlined inputs, textareas, file & range controls | 40px single-line height (56px inside modal dialogs), 4px radius (`--ow-radius-xs`), 1px `--ow-color-outline` border, 2px `--ow-color-focus-ring` inset focus border (no double outline), error state on `[aria-invalid="true"]`, pill `::file-selector-button`, primary range accent | Zero-specificity `:where(...)` rules in `interfaces/google/skin/controls.css`, excluding `.univer-mount *` and `body [class*="univer-"] *` so `html.univer-dark` never disables workspace dialog or form controls |
| Native selects (`<select>`) | 40px height, crisp 18px Material chevron mask icon (`::picker-icon`) rotating on `:open`, rounded GM3 popup menu with dark-mode surface & border separation | Progressive `@supports (appearance: base-select)` with `::picker(select)` popup menu (`--ow-color-surface-tonal` + `--ow-color-divider-soft` border in dark mode), plus a single-layer `conic-gradient` chevron fallback |
| Checkboxes, radios & switches | 18×18px checkbox (2px radius, mask checkmark/minus, hover/active state halo), 20×20px radio (10px inner dot, hover/active state halo), 44×26px logical-RTL pill switch (`input[type="checkbox"][role="switch"]`) with elevated thumb and checkmark | Styled globally in `interfaces/google/skin/controls.css` with logical properties for RTL and full light/dark/brand-color support |
| Header icon buttons & plain tooltips (2026-12-09) | 40×40px circular icon buttons (`border-radius: 9999px`) with 24×24px optical icons, 4px uniform spacing in header action groups, smooth `--ow-color-state-hover-variant` circular hover halo, `--ow-color-secondary-container` / `--ow-color-on-secondary-container` active state, and Material 3 plain tooltips (`inverse-surface` / `on-inverse-surface`, `Label Medium` 12/16px, 4px radius, 200ms hover delay, immediate `:focus-visible`, clamped 8px inside the viewport) | Standardized across `interfaces/google/skin/{shell,panels,home}.css`, `modules/drive/client/drive.css`, `modules/chat/client/chat.css`, `modules/notifications/client/notifications.css`, `platform/client-core/src/panels.tsx`, and global `TooltipHost` (`platform/client-core/src/TooltipHost.tsx`) |

### Control geometry across interface packs

Use the semantic dimensions in each pack's `tokens/shared.tokens.json`. Regenerate the skin with `node interfaces/tools/tokens.mjs --write`. Choose one density for a row and let the active pack supply its measurements.

| Metric | CSS variable | Google | Slack |
| --- | --- | ---: | ---: |
| Single-line field, action, square icon button | `--ow-control-height-default` | 40px | 36px |
| Compact action or icon button | `--ow-control-height-compact` | 32px | 28px |
| Checkbox side | `--ow-control-size-checkbox` | 18px | 18px |
| Radio diameter | `--ow-control-size-radio` | 20px | 18px |
| Label to control or hint | `--ow-control-gap-label` | 4px | 4px |
| Adjacent actions | `--ow-control-gap-inline` | 8px | 8px |
| Stacked fields | `--ow-control-gap-field` | 12px | 12px |
| Separate cards or sections | `--ow-control-gap-section` | 16px | 16px |

- Size the border box. Preserve the same bounds for primary, secondary, selected, focused, disabled and saving states. Reserve space for feedback or use an overlay so a response cannot push the next target away.
- Center each icon on both axes with zero button padding. Keep the icon square when space shrinks. Search bars, floating-label fields, touch targets and prominent create actions may use their documented larger sizes. Align adjacent controls on their vertical centers.
- Align stacked fields at both inline edges and trailing actions at the form's inline end. Center switches in their rows. Align a checkbox or radio with the first line of a multi-line label using half the difference between line height and control size.
- Give flexible fields a zero minimum inline size. Wrap complete controls with a gap on narrow screens. Keep each selected value on one line with space for its indicator.
- Exercise a real page in both packs. [Geometry tests](../../tests/interface-geometry.spec.ts) check positions in CSS pixels with up to 1px for subpixel rounding. [Settings tests](../../tests/settings-layout.spec.ts) cover long values, card spacing and pending, failed and repeated changes.

### Native selection fields

Both interface packs use [Select and SelectControl](../../platform/client-core/src/ui/Select.tsx). Use `Select` for a field with its own label, hint or error and `SelectControl` inside an existing label or toolbar. Both keep the native form value, keyboard handling and option list. A single-value control reserves space for the arrow and shows the selected option on one line. In browsers supporting customizable selects, the browser copies the selected option into `selectedcontent`. Only this text box shrinks and shows an ellipsis. Long options can wrap in the open picker. Other browsers use their native value rendering. Multiple selection and list boxes keep their own layout.

### Icons

The default `google` interface pack uses Google Material Symbols Outlined (`wght=400`), generated into `@open-workspace/client-core/ui/icons` (one tree-shakable module per symbol) by `scripts/icons.mjs` and overridable per semantic name by another interface pack via `InterfacePack.icons.resolve` ([interfaces/DESIGN.md](../../interfaces/DESIGN.md)).

- **Optical sizes (`opsz`).** Every symbol selects the path designed for its rendered pixel size (`resolveSymbolPath`): `opsz=20` for sizes ≤ 20px (sidebars, menus, dense controls, list rows), `opsz=24` for 21–39px (top bar actions, primary buttons, standard controls), and `opsz=48` for ≥ 40px (empty states and large illustrations).
- **Active-state fill (`FILL=1`).** Navigation, folder, toggle, rating, status, and product symbols ship solid `FILL=1` variants rendered via `filled={isActive}` on active sidebar entries, selected folders, starred/pinned/rated items, and active toggle buttons.
- **Standard UI size ladder.** UI icons snap to `16px` (compact buttons, inline metadata, form controls), `18px` (secondary navigation, tabs, chips), `20px` (primary sidebar navigation, menu entries, panel actions), `24px` (header bar icon buttons, primary create/FAB buttons), and `48px` (empty states), with `14px` reserved for compact badges and chips. Off-grid odd pixel sizes (`13`, `15`, `17`, `19`, `21`, `23`) and `strokeWidth` overrides are not used on Material Symbol components.
- **Product marks (`ProductIcon`).** App tiles (`size >= 22`) render harmonized filled marks centered inside rounded product-colored tiles, while compact inline marks (`size < 22`, such as lists and menus) render bare glyphs in the app's color.

Univer receives the primary and neutral ramps through its theme API in editors and in the light render page, and open editors stay synchronized live (`modules/office/client/theme.ts`, `syncEditorTheme`) whenever `data-theme` or the organization brand (`TOKENS_CHANGED`) changes without reloading. SDK typography, radii, and panels whose colors come from other SDK ramps or authored content retain their own values. Drive and the editor shell take their control sizes, typography, colors and elevations from the pack. The file preview keeps a dark stage and light document surface in both contexts. The signed-in comparison of 2026-11-23 follows.

### Drive and Docs, measured on 2026-11-23

Read from the signed-in Google Drive and Google Docs in a Chrome window of 1440×900 (a viewport of 1440×747 at 2× device scale), light theme, and from this application at the same viewport.

| Part | Google | This application |
| --- | --- | --- |
| Page | `#f8fafd` behind a white content panel from (257, 63), radius 16px 16px 0 0, which runs to the bottom of the window | The panel starts at (257, 64) with the same colors. Its upper corners have a 16px radius and its square lower corners reach the bottom of the viewport |
| Search | 834×48 at (256, 7), `#e9eef6`, radius 28px; input 16px/24px | The same; y 8 |
| New | 101×56 at (16, 71), white, radius 16px, padding 18px 20px 18px 16px; shadow `0 1px 2px rgb(0 0 0 / .3), 0 1px 3px 1px rgb(0 0 0 / .15)` | The same dimensions. The label was 400 on the baseline and 500 with the [Drive button fix](https://github.com/dream-num/open-workspace/pull/248). |
| Navigation | Entries 224×32, fully rounded, 14px/20px; current entry `#c2e7ff` | The same |
| Title | 24px/32px at x 277, y 83 | The same; the title is a 40px button that starts at x 261 |
| Filter chips | 32px high, radius 8px, 1px `#747775`, 500 14px/16px `#444746` | The same |
| Folder and file cards | Folder 48px high, file card square, `#f0f4f9`, radius 12px; 259px wide in four columns | The desktop grid reserves 56px on the right. Four cards fit at 258.5px each (259px rounded), down from 270.5px (271px rounded). Folder tiles remain 48px high and file cards remain square |
| Menu | 320px wide, `#f0f4f9`, radius 4px, 8px padding; entries 32px, padding 6px 12px; 20px icon at +12 in `#444746`; label 14px/20px at +48; shortcut 500 11px/16px `#444746`; separator `#e1e3e1` with 8px above and below | The same; the separator is a 1px line |
| Dialog | 405px wide, white, radius 28px; title 24px/32px with padding 24px 24px 16px; a 56px outlined field whose focus border is 3px `#0b57d0`, radius 4px; 40px text buttons, radius 20px, padding 0 12px, label 500 14px/20px `#0b57d0`; scrim `rgb(0 0 0 / .32)` | The same geometry. Text buttons were 400 `#1f1f1f` on the baseline and 500 `#0b57d0` with the Drive button fix in #248. The focus border is 1px plus a 2px inset ring |
| Snackbar | One notice measured 457×68, with a `#1f1f1f` background, 2px radius and white 14px/20px text. The record omits the action and message | “Folder created” with Close measured 167×48. “Folder moved to trash” with Undo and Close measured 267×48. Both had a `#303030` background, 4px radius and `#f2f2f2` text at 14px/20px |
| Docs | Title and menus in two rows; the menu bar at x 54, y 34, 14px, items padded 2px 7px with radius 4px; the toolbar a 1408×40 capsule at (16, 65), `#f0f4f9`, radius 28px, padding 0 8px; toolbar buttons 30×30, radius 4px; Share 91×40 on `#c2e7ff`, 500 14px/20px `#004a77` | The same, as [editor.md](editor.md) records from 2026-11-19 |

The two English Workspace notices also fit at 390×844, 24px from the left and bottom. Close dismissed the creation notice with Enter on desktop and a tap on the phone. Undo restored the trashed folder, which remained visible after reload on both. Comparing these two actions with Google Drive still requires its message and available controls for each action.

Google's menus, dialogs and buttons now name "Google Sans Flex" first in their font stack and Drive's page "Google Sans"; this application ships Google Sans and Roboto.

Not measured in this pass: the 390×844 width, since the Chrome window cannot be narrower than a 606px viewport and Drive keeps its desktop layout there, scrolling sideways; and the dark theme, since switching it is a preference of the account; it was read on 2026-11-24 with that preference changed for the reading and set back ([drive.md](drive.md#google-drive-in-the-dark-theme)). The phone width was read on 2026-11-24 in a browser that emulates it: [what Google serves to a phone browser](references.md#what-google-serves-to-a-phone-browser).

## People

**Person identity is a workspace-wide interaction (PEO-002).** Every UI element that represents an identifiable person must show their avatar and open the shared person card on hover, keyboard focus and tap. This includes stakeholders, task owners, organizers, selected invitees and attendees in both quick and full editors. Use `PersonChip` for an avatar and name, or `PersonName` around the shared avatar and any custom label or response badge. Use the workspace avatar fallback when a picture is missing. Give an avatar-only trigger an accessible name.

Keep the card trigger separate from selection, removal, editing and navigation. Inspecting a person must leave the selection and draft intact. Escape dismisses the card first. Resolve cards through the shared directory with the viewer's access. For an unavailable profile, show only identity details already visible to the viewer. Verify pointer, keyboard and touch access, including inside scrolling dialogs and with long names.

In a people or recipient picker, hover or tap the picture to inspect a result. With the text field focused, use Alt+Enter to inspect the active match. Escape returns to the same search. Activate the name or press Enter in the field to select the person. A name inside a history sentence uses the same chip. Keep an aggregate control such as the editor's presence button available to open the roster, where each person has their own card.

The project invitation editor was checked in Chrome at 1440 × 1060 and 390 × 844. Its card measured 320 × 288 px in both layouts. Every corner remained inside the viewport and above the dialog. Compact bylines use 20 px avatars, selected people use 24 px and directory rows use 32–36 px. Both skins use their existing card, spacing, elevation and theme tokens.

The shared people picker, the @ menu, the mention pill, the person card (PE1) and the group card (PE2) of `platform/client-core/src/people/` ( [requirements-people-and-mentions.md](../requirements-people-and-mentions.md)). They were built on 2026-11-24 from measures already recorded; nothing new was measured, and the comparison side by side with Google's is still to be made.

| Part | Built after | Measures |
| --- | --- | --- |
| Picker and @ menu | Google Chat's mention picker as measured on 2026-11-23 ([chat.md](chat.md), "Mention picker") | A panel up to 533 px wide and 392 px high, white, radius 28 px, a 2 px `#f0f4f9` border and a shadow; headings People, Groups, Agents in 500 14px/20px `#444746`; rows 44 px, padding 0 12px 0 16px, the active one `#e1e3e1`; a 32 px picture, the name 14px/20px, the address or what marks the entry (a guest, an agent's person, a group's size) 12px/16px; "No more results" 14px `#747775`. It opens under a field and above a composer |
| Mention in a text | Google Chat's sent mention ([chat.md](chat.md), "A mention and reactions") | A pill 18 px high, radius 9999 px, 500 14px `#0b57d0` on white; a mention of the reader `#00639b` with white 700 text |
| Person card (PEO-002) | Open Workspace in Chrome on 2026-12-15 at 1440 × 900 and 390 × 844. Google's hover card is still to be captured. | Up to 320 px wide with 16 px corners and padding. The 64 px picture sits 16 px from the name (500 20px/28px) and source badge. A signature that starts with the job title and a middle dot takes the title's place. Details use 13px/20px text with 8 px between rows. The department and shared chats open a second 320 px card 8 px beside the first, or replace the contents with a back button when neither side fits. Long addresses stay on one line with the full address on hover. The team count lines up with the other values. Shared chats load ten at a time with 32 px conversation avatars, direct members on expansion. The Groups action lists visible directory groups except automatic department groups. A divider separates the centered 36 px actions (40 px on touch screens), spaced 16 px apart. Tall cards stay scrollable inside the viewport. |
| Group card (PE2) | Not measured: Google's group hover card is still to be captured | The person card's frame and name style, the group's 64 px picture, the name, the address and the member count; the description; the members as a list of 24 px pictures and names, 4 px apart, rows at least 28 px, a held group's members indented 32 px under it, the list scrolling past 240 px; "Administered by"; the actions, Copy email and, for whoever administers the group, "Manage in Admin" as a link drawn as the same outlined button. Every card is placed with `position: fixed` under its name, 4 px below it, kept 8 px inside the window |
| Notice after a mention (MN1) | Nothing of Google's: Google tells a mention at once and has no notice of it. A deliberate difference (decision 0094, point 2), so there is no product to measure or to set it beside. Drawn as the workspace's own snackbar, from the measures recorded for Drive's ("Snackbar" above) and for the Undo of Calendar's ([calendar.md](calendar.md)) | "Grace Hopper will be notified in 5 seconds" with "Undo", then "Undone. Nobody was notified.", in Chat "Undone. Grace Hopper won't be notified of the mention, but can still see the message.", or "Too late to undo: already notified." for 4 seconds. Undo also answers to Alt+Shift+Z while the notice shows. 48 px high and as wide as its text, at most 568 px; fixed 24 px from the start edge and from the bottom, since the attention card holds the end edge; the pack's inverse surface (`#303030`), radius 4 px, the menu's elevation; the text 400 14px/20px `#f2f2f2`, padding 0 8px 0 16px, the seconds in tabular figures so the line does not shift as they count down; "Undo" a text button 32 px high, padding 0 10px, 500 14px/20px `#a8c7fa`, 8 px after the text. Under 670 px it spans the window, 16 px from the sides and the bottom. Read out once per set of people, not once a second. In Chat it stands 136 px from the bottom, above the composer |

## Size budget

| Measure | Now | Budget |
| --- | --- | --- |
| The first script (gzip) | About 84 KB (2026-11-22), checked at the end of every build by `scripts/budget.mjs`. Every app's page, Drive's included, the home pages and the viewer load on demand; the message catalogs load with their language, English included, and the menus' catalogs with the first editor; the message formatter (about 10 KB) loads beside them; icons are one module each | 100 KB |
| Editor code loaded by a file list | None | None: editors and their languages load when a file opens |
| Code shared by all editors (gzip) | 2.9 MB, loaded with the first editor | Open. It contains code not every product needs and should be split first |
| Each product's own code (gzip) | Sheets 466 KB, Docs 311 KB, Slides 50 KB, Smart Tables 59 KB, Whiteboard 435 KB, PDF 213 KB | Separate chunks that do not weigh on each other |

## Known limits

| Matter | State |
| --- | --- |
| Opening an existing PDF | With the server running: "Open with PDF" on an uploaded PDF in Drive, or File › Import in the editor |
| Board's Office import, comments and version history for PDF, printing a Base | Not in the SDK. Board's PowerPoint export covers the current page |
| Presenter view in Slides | The SDK opens the audience view in a second window whose page the application has to provide. Not built |
| Board's asset library | The plugin is installed; it needs asset packs from the application |
| Context menus | The SDK's own. Whether to rebuild them after Google's is undecided |
| The same file in two windows | The second to save is told that the file changed elsewhere and to reload. Editing together waits for collaboration |
| What was not measured | Drive's viewer; Google's list view (taken from its Storage page); the pixels of toolbar icons |

[Flows](flows.md) covers the editor, its panel and the outstanding Workspace Studio reference measurements.

## MCP / CLI settings

The account menu's connection page reuses the personal Settings layout, with one column of outlined cards and the same account and product navigation. Chromium measured the light page on 2026-11-22. The reference is the workspace’s [Language and region page](settings.md). The shared account menu follows the [measured account controls](drive.md). Client examples follow the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) and [Claude Code MCP guide](https://code.claude.com/docs/en/mcp).

| Viewport | Card width | Horizontal content | Row padding | Border / radius | Heading |
| --- | --- | --- | --- | --- | --- |
| 1440 × 900 | 688 px | 1440 px | 16 × 24 px | 1 px #e0e3e7 / 8 px | Google Sans Variable, 28/36 px |
| 390 × 844 | 358 px | 390 px | 16 × 24 px | 1 px #e0e3e7 / 8 px | Google Sans Variable, 28/36 px |

In a side-by-side comparison at 1440 px, the Settings and connection panels measured 736 px and 720 px. At 390 px both panels filled the viewport, with 16 px on each side. The Settings form uses a 32 px desktop heading and a 24 px mobile heading. The connection page groups several setup methods under a centered 28 px heading at both widths. The browser tests attach cropped views of Settings, the keyboard-opened client examples and a granted test app with its revocation control focused at each size.

The VS Code example is JSON for the client's workspace `mcp.json`. The Claude Code example is a terminal command. Both copy the selected address and share the workspace’s copy control. Local deployments show that they need no token. On a deployment with accounts, the page leads to My agents, where the person's connected apps are listed with what each may do and disconnected ([sign-in.md](sign-in.md#my-agents)). The CLI card gives instructions for running from a checkout and shows device sign-in only on deployments with accounts.

## Linking a chat account

The [chat consent page](../../modules/identity/client/PlatformLinkPage.tsx) follows [the Google consent reference](sign-in.md#an-app-asking-for-access). The account column identifies the signed-in person, organization and outside speaker. The permission column names the bot and draws its one item, to reply in the conversations where the speaker mentions it, with client-core's `ConsentItems`: unchecked, with a duration once checked. Cancel ends the review. The primary action is client-core's `ConsentPrimaryAction`, which names what it allows and for how long ("Allow replying in conversations where you mention Example bot for 7 days"); it links the accounts and grants the selection.

The consent stylesheet gives the card a 1040px maximum width, 28px radius and 36px padding. Its two 460px columns have a 48px gap at 1440px. Permission rows have an 81px minimum height and the primary button has a 40px minimum height. At 390px the columns stack with 24px side padding. These values come from the existing consent skin. The browser scenario passes at 1440×900 and 390×844 on the owner's Mac runner; the screens were not compared with Google's, to which this batch had no access.

## A task from a chat platform

The [private task page](../../modules/identity/client/PlatformTaskPage.tsx) uses the chat consent card above. Its left column shows the verified mention and its origin. The right column shows the state, the question the agent asks before a write in the consent notice box, and the owner's actions: Cancel task, and Decline and Allow while an approval waits. The shared stylesheet sets a 1040px maximum card width, 28px radius, 36px padding and a 48px desktop column gap. Buttons have a 40px minimum height and a 20px radius. At 390px the columns stack with 24px side padding. These are stylesheet values. The [browser scenarios](../../tests/chat-platform-task.spec.ts) capture the signed-out, waiting, finished, cancelled and unavailable states at 1440×900 and 390×844, and pass on the owner's Mac runner. They were not compared with a Google screen, to which this batch had no access.

## Account security

Signing in and security gains a card "Browsers for protected files" (EN2, ENT-021, ENT-023, ENT-026), after Google Account › Security › Your devices: one row per browser that asked to open protected files, with what it is ("Chrome on Windows", "This browser" for the one in use), whether its key is in the device's hardware (DBSC) or in the browser, its state (approved, waiting, revoked) and when it was last verified; "Verify again" on this browser, and "Sign out" on each, which revokes it after a WebAuthn check. A refusal of protected content leads here with the places in the address (`#/security?protect=drive.file:<id>`), and the card then offers "Ask for approval". The card is the page's existing outlined card (`ca-card`, `ca-row`): no new measures.

Not measured: Google Account › Security › Your devices was not captured for this package (the agent that built it had no access to Google's pages). What differs, from Google's published help rather than a measure: Google lists devices with an icon per kind and opens a page per device with its last activity and location; here the row says what the browser is and does what Google's "Sign out" does, without a page of its own. The next person with access measures Your devices at 1440x900 and 390x844 and records it here.

