# Interface packs: page regions, one component layer, multi-palette themes, the organization's choice and a Slack pack

*Status: revised proposal of 2026-12-13, settled in discussion with the owner, implementation underway on `wp/u5-u9-interface-packs`. Reconciled against `origin/main` at `31639a95c`; Slack's web client was surveyed comprehensively on 2026-12-13 at `1440×900` and `1024×768` across Light, Dark, and four built-in palettes (`Lagoon` Blue, `Gray`, `Jade`, `Aubergine`), interactive menus, dialogs, search, Canvas, and profile panes (section 4.8; 44 reference captures held locally as working material per [ui/references.md](../ui/references.md) rule 6, never committed). Every page of the workspace was mapped on `main` (section 4.10). It answers MOD-01, MOD-02, EXT-01, EXT-02 and EXT-10 of the [requirements](../requirements.md). It extends [A replaceable interface](interface.md) and changes two of its settled points (section 2). Decision record [0107](../decisions/0107-interface-packs-slack-and-organization-choice.md) records the settled choices.*

This document is the brief for the agents who build it. Section 7 gives the packages in order, each with its brief. Section 8 is the acceptance for the whole. Section 5 is the rule that overrides every other: **the Google pack must not get worse, both packs receive thorough regression, and the architecture meets extensibility, maintainability, frontend performance, and production stability targets.**

## 1. Goal and what is out of scope

**Goal.** The workspace can wear a second interface that differs from Google's in layout as well as in look, following Slack's layout (a full-width top bar, a left rail of apps, an optional translucent app sidebar, and a rounded content sheet) with a clean **Blue** default palette and curated multi-palette presets in both Light and Dark modes. The administrator of an organization chooses which installed interface pack the organization wears. Packs are **independently installable** with zero inter-pack dependencies and **O(1) client load** (only the active pack's JS, CSS, and fonts download to the browser). The architecture keeps layout, components, look, tokens, and interaction cleanly apart—and pre-aligns its contracts for Microsoft 365 (U3, including command ribbons and a top-left waffle Suite Bar) and future packs—so each new pack costs a pack and never a rewrite.

**Out of scope:**

- A layout pack chosen per department, per group or per person (section 2, points 2 and 3).
- One component library per pack, such as Material for Google, shadcn for Slack and Fluent for Microsoft 365 (point 6).
- Slack's marks, logos, illustrations, sounds, emoji set, upgrade prompts or help texts. Layout, measures and behavior are followed; marks are drawn for this project ([ui/references.md](../ui/references.md), rule 5).
- A bottom tab bar on a phone. The Slack pack keeps today's phone drawer layout in its first version.
- The Microsoft 365 pack (U3). It stays in Phase 2 and builds directly on the contracts established here (including the `EditorArrangement` ribbon extension point).
- An organization uploading code, stylesheets or fonts. Packs are installed with the deployment, and an organization's choices are data.
- Module-internal list virtualization (e.g., virtualizing 10,000+ rows inside Chat/Drive/Mail). This plan guarantees the shell, frame, CSS cascade, palette switching, and shared controls never become a frontend performance bottleneck and adds a UI performance benchmark; module-internal virtualization stays in each module's own performance work.

## 2. What was settled

Settled by the owner on 2026-12-12 and refined on 2026-12-13 after full Slack survey and independent architecture review. Decision record [0107](../decisions/0107-interface-packs-slack-and-organization-choice.md) records these with their alternatives.

1. **Slack comes before Microsoft 365, and in Phase 1.** Microsoft 365's top-bar layout is closer to Google's, whereas Slack's full-width bar + left rail + optional sidebar + rounded sheet proves the region contract hardest while also sharing chrome tokens and a content-header/command-bar split with Microsoft 365. This changes "Which comes second" (the owner, 2026-11-20) in [interface.md section 8](interface.md#8-how-far-a-company-can-go) and amends [decision 0084](../decisions/0084-phase-1-boundary.md), which deferred the second pack to Phase 2.
2. **The organization chooses the layout pack.** The deployment installs packs (`pnpm features`). An organization's administrator chooses one of those installed. Departments, groups and people cannot change the layout pack. This replaces "A person may change to another of the offered packs" (the owner, 2026-11-20). Reason: people who work together, train each other and support each other see the same spatial layout.
3. **A person changes what affects their own eyes:** light or dark (`workspace.interface.theme`, default `system`) and, unless locked by the organization, the color palette preset (`workspace.interface.palette`, default `blue`), later density and text size. None of these change where anything stands.
4. **The brand stays at the organization** and is worn over whichever pack the organization chose ([interfaces/DESIGN.md, Brand](../../interfaces/DESIGN.md#brand)). On dark-chrome packs (Slack, and later Microsoft 365's Suite Bar), the brand color maps to its ramp's **dark step (`800`/`900`)** so every chrome/sidebar contrast pair passes WCAG 2.2 AA (4.5:1) across the entire brand wheel in both Light and Dark.
5. **Four layers, each written in part and resolved in order:** platform defaults, then the pack (code, installed with the deployment), then the organization's configuration (data), then the person's comfort settings (data). The organization and user layers use the existing configuration service ([decision 0074](../decisions/0074-departments.md)).
6. **One headless component layer, performance-first.** Complex interactive controls (dialogs, popovers, menus, tooltips, tabs, switches) come once from Base UI, wrapped in `platform/client-core/src/ui/` with per-component subpath exports (no single barrel). Standard form selects keep **native `<select>`** styled progressively with CSS `appearance: base-select` (0 KB extra JS, single DOM node, zero Floating UI observers, all 133 existing Playwright `.selectOption()` E2E tests preserved); Base UI `Popover`/`Menu` is used only for multi-select, async, or rich-content pickers. All 18 remaining `MaterialButton` usages across the repository are replaced in Phase 1 and `@material/web` is removed cleanly.
7. **Two-tier page regions replace page-by-page frames.** A **persistent outer shell** (`AppShell`) stays mounted above routes in `WorkspacePage` (`banner`, `topBar`, `rail`, `aside`/`PanelHost`), while `<KeptHost/>` stays mounted outside `WorkspacePage` ([decision 0097](../decisions/0097-the-call-stays-in-the-tab.md)) so streaming Copilot panels and active WebRTC calls never unmount on route changes. Each page declaratively renders `<PageSurface>` inside the route slot (`sidebarHeader`, `sidebar`, `contentHeader`, `content`) so sidebar and content share local React state with zero portals and zero double-render flash.
8. **Modules declare presentation options** where a difference is structural rather than a color, for example Chat's messages as bubbles or flat rows. The pack gives each option its value. A module never branches on which pack is worn.
9. **Default Blue + curated multi-palette presets, Light and Dark.** The Slack pack defaults to a professional ocean **Blue** (`blue`, modeled on Slack's `Lagoon`) rather than Slack's trademark purple, and offers curated presets (`blue`, `slate`, `emerald`, `plum`) implemented as DTCG `palette` modifier contexts (`data-palette`) supporting both Light and Dark with zero extra JS or CSS requests.
10. **Independently installable packs with zero inter-pack dependencies and O(1) client load.** Packs depend only on `core`, `intl`, and `client-core`—never on another pack—so any single pack (Google alone, Slack alone, or both, or 10 packs) can be installed via `pnpm features`. The entry script carries only a tiny metadata descriptor list (`~50 bytes/pack`) with `load: () => import(...)`; the browser downloads only the active pack's JS chunk, CSS `<link>` files, and fonts.
11. **The boundaries first, the features later.** The plan builds the parts that are expensive to change afterwards (two-tier regions, CSS `@layer` cascade, component layer, multi-palette chrome tokens, O(1) pack loader, configuration resolution, and performance/stability guardrails) and leaves out optional features that add cleanly later (section 4.9).

## 3. Where the code stands

Verified facts on `origin/main` at `16595c466` that the packages start from.

| Area | Today (`main@16595c466`) | What it means here |
| --- | --- | --- |
| Pack contract | [`interface.ts`](../../platform/client-core/src/interface.ts), `INTERFACE_CONTRACT = 1`: tokens, skin (`stylesheets` and lazy `parts`), icons (with `products`: sprite, colors, panel symbols), frames `bar`, `editor`, `home`, arrangement `editor` and `navigation` | No outer shell frame or pack capability flags, so a pack cannot put a persistent rail beside every app or declare whether it owns workspace places in `file` mode |
| Static Google coupling | Both `apps/web/src/main.tsx` AND `apps/web/src/embed.tsx` statically import `@fontsource-variable/*` fonts, Google's `tokens.css` and skin stylesheets, and call `installPack(google)`; `apps/web/src/navigation.test.ts` imports `@open-workspace/interface-google/arrange/navigation` | All three must decouple so runtime selection works everywhere, Slack downloads 0 KB Google fonts, and AC11 passes |
| App pages & live persistence | Every signed-in page passes through `WorkspacePage` (`workspace.tsx`), while `<KeptHost/>` (`MiniCall`, Chat recording) sits **outside** `<WorkspacePage/>` so calls survive route changes. About 22 pages draw `ProductBar`; Chat, Drive, Mail and Meet draw their own bars (`Mail` copies Google's `.ph-bar` markup); `AccountShell` wraps account pages | Moving `KeptHost` inside `WorkspacePage` would break calls; putting `AppShell` inside each `<Page>` would unmount Copilot `PanelHost` on route change. Two-tier persistence solves both |
| Bar internals & exact Google order | Calendar and Sites select `> .ph-bar`; Approvals, Contacts and Decisions select `:not(.ph-bar button)`; Localization selects `.lr-shell .ph-bar`; Calendar, Mail and Admin select `.ph-bar-start`, `.ph-bar-end`, `.ph-bar-navigation`. In `WebMail.tsx`, `MailboxMenu` sits **after** `AppPanels` and `AppsLauncher`; in `Chat.tsx`, `AppPanels` is passed to `AppsLauncher`'s `beforeLauncher` (after `PanelButtons`, `status`, `help`); in `Drive.tsx`, a custom `help` menu (`Quick guide`) is passed to `AppsLauncher` | Splitting `barSearch`/`barNavigation`/`helpExtras` and preserving Google's exact bar ordering in the Google frame prevents visual regressions on Mail, Chat, and Drive |
| `PanelHost` geometry & style recalc | `panels.tsx` sets `--side-panel-width` on `document.documentElement` (`:root`) on every pointermove; `panels.css` pushes `#root` via `body.panel-open #root` with `top: 0` on normal pages and `top: 60px` on desktop editors | Writing dynamic drag width to `:root` triggers full-document style recalculation; moving dynamic geometry vars to `.ow-app` fixes drag FPS under heavy DOM |
| Shared components | `ui/Checkbox.tsx`, `ui/MaterialButton.tsx` (the only user of `@material/web`, referenced in **18 files across 6 modules**: `calendar` 6, `meet` 6, `copilot` 3, `decisions` 1, `notifications` 1, `sites` 1), `ui/MenuBar.tsx`, `ui/Toolbar.tsx`; `Popover` and `Modal` in `shell.tsx`; Base UI imported in **6 files** | Replacing all 18 `MaterialButton` sites in Phase 1 removes `@material/web` completely |
| Raw controls & E2E selects | In **439** `.tsx` files of `modules/*/client`: **2,621** `<button>`, **1,351** `<input>`, **532** `<select>`, **12** `<dialog>`, **20** `role="dialog"`, **13** `role="menu"`. **133** Playwright test files call `.selectOption()`, which requires native `<select>` | Keeping native `<select>` with CSS `appearance: base-select` preserves all 133 tests and avoids DOM/JS bloat |
| App stylesheets & color literals | **14,605** lines across 68 CSS files in `modules/*/client` (`chat.css`: **1,848** lines), with **307** hex / **348** total color literals; `100dvh` also appears in Approvals, Meet, Groups, Sites, Drive Preview, Chat, Mail, Calendar, Admin, Copilot, Requests, Flows | Clearing all 348 color literals early (finishing U1's remainder) prevents white-box leaks in Dark mode across apps not yet migrated to Base UI components |
| Skin & token tooling | [`skin.ts`](../../platform/client-core/src/skin.ts) and `skin.test.ts` already scan all `interfaces/*/skin/*.css`; however `interfaces/tools/tokens.mjs` and `scripts/tokens.test.mjs` hardcode `../google/tokens/` | Token tooling and contrast tests must be generalized to iterate all installed/present packs and all palette contexts |
| Configuration & unauthenticated boot | [`configuration.ts`](../../platform/core/src/configuration.ts) defines `ConfigScope = "installation" \| "organization" \| "department" \| "group" \| "user"` (deployment comes from `file`/`environment`/`default`). Brand settings (`workspace.brand.*`) live in `platform/server-core/src/config/brand.ts` and `modules/admin/server/brand.ts`. `GET /workspace-api/status` (`serverStatus()`) already exists unauthenticated and serves pre-sign-in localization metadata | Reuse `GET /workspace-api/status` for pre-sign-in deployment pack (zero extra route or RTT); add `account.appearance.*` for user theme/palette |
| Features, registration & boundaries | [`boundaries.mjs`](../../scripts/boundaries.mjs) forbids inter-pack dependencies; [`modules.mjs`](../../scripts/modules.mjs) generates `server`, `client`, `admin` lists but not `interface`; [`features.mjs`](../../scripts/features.mjs) scans only `modules/*/module.json` | Extend `features.mjs` and `modules.mjs` for `interfaces/*`; keep `boundaries.mjs` strict (zero inter-pack dependencies) so any pack installs standalone |
| Visual, perf & CI tests | Zero `toHaveScreenshot` in `tests/`; `tests/perf/` holds backend chat/meet/agent scripts only (no frontend FCP/FPS harness); `.github/scripts/test-shards.mjs` shards **all** discovered E2E tests and does **not** select tests by PR diff | U5 adds visual + style/rect baseline; U8 adds `tests/perf/ui-shell.mts`; U9 adds path-based PR selection for secondary packs + full matrix on `main`/nightly |
| Chat messages | `.ch-message` is a 2-column avatar+body grid, **except `.ch-message.own` sets `.ch-gutter { display: none }` and right-aligns body/bubble/reactions (`justify-self: end`, `margin-inline-start: auto`)** | Slack flat presentation (`chat.message: "flat"`) must both remove bubbles AND restore `.ch-gutter` + left-alignment on `.ch-message.own` |

## 4. The architecture

### 4.1 Layers, settings, and decision-0084 justifications

```text
platform defaults     every region, component, token, and option has a plain default
  ↓ overridden by
the pack              code installed with the deployment: tokens, palettes, skin, frames, capabilities, arrangement
  ↓ overridden by
the organization      data: which pack, default palette (lockable), brand (color, marks, shape, font, links)
  ↓ overridden by
the person            data: light/dark (`theme`), palette preset (unless locked by org), later density & text size
```

Settings resolved by the existing configuration service (`platform/core/src/configuration.ts`):

| Setting | `ConfigScope[]` (plus deployment via env/file) | Holds | Default | Why the default is not enough ([decision 0084](../decisions/0084-phase-1-boundary.md) §5.1) |
| --- | --- | --- | --- | --- |
| `workspace.interface.pack` | `["installation", "organization"]` | The layout pack worn | First installed pack (`"google"` when installed) | Organizations migrating from Slack or Microsoft 365 need their workspace to wear the layout their teams already know, while deployments may install one or several packs |
| `workspace.interface.theme` | `["user"]` | `"system" \| "light" \| "dark"` | `"system"` | Users frequently prefer explicit light or dark mode inside the workspace independent of their OS setting |
| `workspace.interface.palette` | `["organization", "user"]` | Pack palette preset id (e.g., `"blue" \| "slate" \| "emerald" \| "plum"`) | `"blue"` | Gives organizations and users readable visual identity and comfort choices (like Slack's built-in themes) without needing custom CSS or violating contrast; organizations may lock it via the configuration service's existing `lock` mechanism |

None of these declare `department` or `group` scopes. Adding a scope later requires changing only the definition.

### 4.2 Two-tier page regions, modes, and cross-layout compatibility

To guarantee **zero unmount of persistent tools**, **zero portal flash**, and **clean support for Google, Slack, and Microsoft 365**, the page layout is split into two tiers:

1. **Tier 1 — Persistent Outer Shell (`AppShell`, mounted once in `WorkspacePage` above routes):**
   - Owns the places that **must never unmount or flicker** when switching apps: `banner` (`EmergencyStopBanner`), `topBar` container, `rail` (apps switcher + footer `theme`/`account` in Slack), and `aside` (`PanelHost`, so an active streaming Copilot run survives `#/chat` → `#/files` → `#/file/:id`).
   - `<KeptHost/>` (`MiniCall`, Chat recording) remains mounted **outside** `<WorkspacePage/>` ([decision 0097](../decisions/0097-the-call-stays-in-the-tab.md)) and positions itself clear of the rail via `--ow-frame-start`.
2. **Tier 2 — Declarative Route Surface (`<PageSurface>`, rendered at the top of each signed-in page):**
   - Each page declares its `mode` (TypeScript-required prop, enforced at compile time—no extra AST script needed) and supplies its own state-bound regions directly in JSX: `sidebarHeader`, `sidebar`, `barLeading`, `barSearch`, `barNavigation`, `barActions`, `helpExtras`, `accountItems`, and `children` (`content`).
   - Because `sidebar`, `contentHeader`, and `content` render inside the same React tree as the page, they share local state with **zero React portals** and **zero double-render flash**. Only lightweight top-bar descriptors (e.g. `barSearch` / `helpExtras` / `accountItems` when placed in the outer bar) sync via a split, memoized shell context so typing in Chat or scrolling Drive causes **0 re-renders** of the rail.

**Every page has a mode** (closed list; new `immersive` pages require lead approval):

| Mode | Is | Google pack | Slack pack | Future Microsoft 365 pack (U3) |
| --- | --- | --- | --- | --- |
| `workspace` | Standard app page | Today's 64px top bar + optional 256px sidebar | 40px full-width chrome bar + 70px left rail + optional sidebar (S1/S2) or full-width 4-corner rounded sheet (`--no-sidebar`, S3) | 48px full-width Suite Bar (left Waffle) + 48px app rail + optional 220–240px sidebar + 44px Command Bar |
| `file` | One file or full-page task with its own header | Today's `EditorFrame` or viewer, unchanged (no outer rail/bar) | 40px full-width bar + collapsible 70px rail kept (S4); editor/viewer sits inside the content sheet; outer shell owns `panels` and `account` so `EditorFrame` does not duplicate them | 48px Suite Bar (Waffle + file title + search + account), no app rail, Command Ribbon below |
| `immersive` | Takes the full window on purpose (in-call, published site, site preview) | Unchanged | Unchanged: no rail, no bar | Unchanged: no rail, no bar |
| `outside` | Outside signed-in workspace (sign-in, join, consent, setup, onboarding, guest/public, booking, Help, embedded) | Unchanged | No rail, no bar; inherits deployment pack's `tokens.css` and `controls.css` | Same |

**Structured regions** (replacing the ambiguous single `bar.main`):

| Region | Holds | Google pack | Slack pack | Future Microsoft 365 pack |
| --- | --- | --- | --- | --- |
| `barLeading` | Replacement for product mark / page title (e.g. Calendar search back + title) | Replaces mark in 64px bar | Start of the `49px` content header | Start of Command Bar / title area |
| `barSearch` | Search box (Drive `SearchBox`, Mail search + `SearchOptions`, Admin/Contacts/Chat search) | Middle of 64px bar | Centered `28px`-tall search in `40px` full-width top bar | Centered search in `48px` Suite Bar |
| `barNavigation` | Page-level navigation (Calendar Today/arrows/period, Company Home nav, Meet code field) | Middle of 64px bar | Inside the `49px` content header (or `38px` tab strip under it) | Inside the `44px` Command Bar / tab bar |
| `barActions` | Page-owned controls (Chat/Drive/Mail settings, Mail AI toggle, Meet New meeting, Huddle/New actions) | End of 64px bar (Google frame honors Mail's `MailboxMenu` placement after launcher and Chat's `AppPanels` placement so baseline stays exact) | End of the `49px` content header | End of the `44px` Command Bar |
| `helpExtras` | App-specific entries added to the help menu (Drive's `Quick guide`) | Inside the `help` popover beside launcher | Inside the top-bar `?` help menu | Inside the Suite Bar `?` help menu |
| `sidebarHeader` | Sidebar title, org/app switcher, and sidebar actions (filter, compose, `+`) | Not drawn on Google | `49px`-tall header above `sidebar`, horizontally aligned with the `49px` content header; defaults to current app display name when omitted | Optional pane header above sidebar |
| `sidebar` | App's top-level navigation (`dr-side`, `ch-drawer`, `ml-nav`, `ad-nav`, `ac-rail`, `cal-side`, `ct-nav`, `fl-nav`, `mh-rail`, `dc-nav`, `ap-nav`, `cp-sources`) | Today's 256px left column & phone drawer | Translucent column over chrome (`228–260px` S1, or `358px` S2 Master-Detail), flush (`0px` seam) with white content sheet; omitted → `--no-sidebar` S3 full-width 4-corner rounded sheet | 220–240px neutral navigation pane |
| `content` | The page (including app-internal secondary panes like Chat Thread, Profile pane, Decision/Approval details, Flows editor rail) | Today's page | Rounded sheet (`6px` radius, `4px` right/bottom chrome gutter) | Elevated white card surface |
| `aside` | Global `PanelHost` (Copilot) and column-level side panels (`ml-ai-panel`) | Google normal pages: `top: 0` full-height push; desktop editors: `top: 60px` | **Independent `6px`-rounded card** beside `content`, separated by a **`4px` chrome gap**, below the `40px` bar (matching Slackbot's real side pane) | Inline Fluent Drawer beside content below `48px` Suite Bar |
| `accountItems` | App contributions to the account menu (Chat status/quiet hours, Mail org visibility) | In account menu (top right) | In account menu (anchored bottom-left of rail) | In account menu (top right) |
| `overlays` | Dialogs, popovers, tooltips, snackbars | As today | As today | As today |

**Workspace places** (filled by the platform, positioned freely by each pack):

`banner`, `mark`, `apps` (Google: top-right 9 dots; Slack: 70px left rail; MS365: top-left 9-dot Waffle + 48px app rail), `panels`, `status` (notifications bell, Copilot trigger), `help` (with `helpExtras`), `language`, `theme` (Light/Dark/System + palette preset), `account` (with `accountItems`), `dock` (`KeptHost` positioned via `--ow-frame-start`).

**Pack capabilities & geometry rules:**

- `InterfacePack.capabilities` declares structural pack traits in one typed object so modules never branch on pack id:
  - `fileFrameOwnsWorkspacePlaces: boolean` (`false` in Google, `true` in Slack and MS365 — tells `Editor.tsx` not to render duplicate `panels`/`account` inside `EditorFrame`).
  - `asideStyle: "flush" | "card"` (`"flush"` in Google, `"card"` in Slack).
  - `railIconStyle: "product" | "monochrome"` (`"monochrome"` in Slack so rail icons use `app.icon` with `currentColor` for crisp contrast on dark blue/green/plum chrome, while light surfaces keep `ProductIcon`).
  - `editorCommandStyle: "menubar" | "ribbon"` (`"menubar"` in Google and Slack; `"ribbon"` reserved for Microsoft 365 in U3, with shared `interface.*` message keys in `platform/client-core/src/i18n` for rail groups and ribbon tab names).
- **Scoped dynamic CSS variables (anti-recalc-storm rule):** Static layout metrics (`--ow-bar-height`, `--ow-rail-width`, `--ow-frame-top`, `--ow-frame-start`) and theme/palette attributes live on `:root` because they change rarely. High-frequency drag variables (`--ow-sidebar-width`, `--ow-aside-width`, replacing `panels.tsx`'s `:root` `--side-panel-width` writes) live **exclusively on `.ow-app`**, with pointer drags rendering a lightweight guide and committing grid track width + Univer resize notification inside a single `requestAnimationFrame`.
- **Containment & narrow viewports:** `rail`, `sidebar`, `content`, and `aside` sit in isolated CSS Grid tracks with `min-width: 0; min-height: 0; contain: layout style;`. At narrow desktop widths (`1024–1280px`), Slack automatically narrows `sidebar` to `228px`; if wide sidebar + secondary pane/aside leave `< 420px` for primary content, primary collapses gracefully behind a Back button (mirroring Slack's `--primary-collapsed`) or `aside` overlays.
- **All-platform forward-compatibility (GPUI, iOS, Android):** Nothing here implements native clients, but three zero-cost hygiene rules keep every pack contract reusable across Web (React), GPUI (Rust desktop), iOS (SwiftUI), and Android (Jetpack Compose):
  1. **Pure DTCG token sources:** `tokens/*.tokens.json` and `theme.resolver.json` hold pure values/references only (no CSS functions such as `color-mix()` or `calc()` inside JSON; CSS transforms live in `interfaces/tools/tokens.mjs`), so future Rust/Swift/Kotlin emitters compile from the exact same files.
  2. **Pure-data pack metadata apart from React frames:** Each pack keeps its serializable metadata (`id`, `palettes`, `capabilities`, `presentation`, `arrange`) physically separate from its React `frames/`, so native clients can consume the same pack descriptors and navigation/editor arrangements without touching React.
  3. **Semantic server payloads:** `admin.interface.*`, `account.appearance.*`, and `admin.brand.*` return semantic ids (`"slack"`, `"blue"`, `"dark"`) and pre-computed `#rrggbb` ramps only—never platform stylesheet syntax.
- **Browser chrome & native controls:** Boot and theme/palette changes dynamically update `<meta name="theme-color">` (matching `--ow-color-chrome` on Slack or `--ow-color-page` on Google) and `:root` `color-scheme: light | dark` so native scrollbars, date pickers, and `<select>` popups match Light/Dark cleanly.
- **RTL, accessibility, shortcuts & print:** All shell/frame CSS uses logical properties (`direction.test.ts` enforced on every pack), preserves landmark order (`header`, `nav`, `main`, `aside`), skip-to-content flow, and global search/`?` shortcut bindings in both Google and Slack bars, and `@media print` in `base.css` hides `rail`, `bar`, `sidebar`, and `aside` so printed documents never include shell chrome.

### 4.3 One component layer & CSS Cascade Layers (`@layer`)

- **Deterministic CSS Cascade (`@layer`):** `platform/client-core/src/base.css` declares one canonical layer order at line 1:
  ```css
  @layer ow-reset, ow-tokens, ow-base, ow-controls, ow-components, ow-frame, ow-module, ow-utilities;
  ```
  Pack skins wrap `controls.css` in `@layer ow-controls`, component skins in `@layer ow-components`, and shell/home/frame CSS in `@layer ow-frame`; module CSS lives in `@layer ow-module`. Even when dynamic `<link>` pack files or lazy `loadSkinPart()` chunks arrive asynchronously in any order, cascade precedence stays 100% deterministic.
- **Shared editor shell base:** Structural rules shared by every pack's editor frame move into `platform/client-core` so packs never need to import another pack's CSS.
- **Component layer (`platform/client-core/src/ui/`):**
  - **Per-component subpath exports** (`@open-workspace/client-core/ui/button`, `ui/dialog`, `ui/menu`, etc. — no single barrel file) so the 4.3 KB entry script never pulls Base UI eagerly.
  - **Base UI** powers `Dialog`, `Popover`, `Menu`, `MenuBar` (exists), `Tooltip`, `Tabs`, `Switch`, `Checkbox` (exists), `Toolbar` (exists), and rich/multi-select pickers.
  - **Native `<select>` + progressive CSS `appearance: base-select`** powers `ui/Select` (0 KB extra JS, single DOM node, zero Floating UI observers, preserves all **133** Playwright `.selectOption()` tests).
  - **Lightweight semantic wrappers** power `Button`, `IconButton`, `TextField`, `TextArea`, `Radio`, `NavItem`, `ListItem`, `Chip`, `Badge`, `Card`, `Snackbar`, `Banner`.
  - Delivered in **vertical slices** (core shell/form/menu/dialog primitives first, validated immediately in shell + Chat before expanding), rather than building 22 unvalidated components up front.
- **Full `MaterialButton` & `@material/web` removal (plus unused `lucide-react`) in Phase 1:** All **18** `MaterialButton` consumer files across `calendar`, `meet`, `copilot`, `decisions`, `notifications`, and `sites` migrate to `Button` in U7b, removing `MaterialButton`, `@material/web`, and the unused `lucide-react` dependency (0 imports on `main@16595c466`) from `package.json` and [licenses.md](../licenses.md).
- **One shared icon set (`Material Symbols`):** Keep the single local Material Symbols icon pipeline (`scripts/icons.mjs`, 248 tree-shakable SVG components with `opsz 20/24/48` and `filled` support) across packs rather than maintaining a second 248-icon third-party library per pack; use `railIconStyle: "monochrome"` on dark rails and reserve `InterfacePack.icons.resolve` for selective high-impact overrides only.
- **Early full-repo color-literal cleanup (U1 completion):** All **348** color literals across the 68 CSS files in `modules/*/client` are replaced with semantic `--ow-*` tokens before U9 so even apps not yet migrated to Base UI components render cleanly in Light, Dark, and all color palettes.
- **Guardrail checks:** `skin.test.ts` verifies every pack's classes/attributes; a raw-control check tracks `<dialog>`, `role="dialog"`, `role="menu"`, and later `<button>`/`<input>` counts (never rising, falling with each U7b PR); a `100dvh`/fixed-offset check prevents layout regressions.

### 4.4 Presentation options

- Modules declare presentation options in their client manifest (`chat.message`: `"bubble" | "flat"`, default `"bubble"`).
- Packs supply values in `InterfacePack.presentation`; undeclared values are refused at install with the reason.
- Components read `usePresentation("chat.message")` and expose `data-presentation-message="flat"` on their container.
- For `chat.message: "flat"`, Chat's stylesheet removes `.ch-bubble` styling **and** resets `.ch-message.own` from Google's right-aligned/hidden-gutter layout back to a left-aligned 2-column grid with `.ch-gutter` visible (`36×36` rounded-square avatar) and the floating hover action bar anchored top-right.

### 4.5 Independent registration, O(1) lazy loading, zero-waterfall boot, and stability guardrails

- **Independent pack installation (`pnpm features`):** `scripts/features.mjs` discovers `interfaces/*/interface.json` (or `package.json` `openWorkspace.interface` metadata) alongside `modules/*/module.json`. Default install includes all built packs; deployments may install any subset—including Google alone or Slack alone.
- **Zero inter-pack dependencies:** `scripts/boundaries.mjs` stays strict (`interface pack` may depend only on `core`, `intl`, `client-core`).
- **Generated registries (`pnpm modules`):**
  - **Client (`apps/web/src/interfaces.ts`, uncommitted):** Exports **only tiny metadata descriptors** (`~50 bytes/pack`: `id`, `name`, `palettes`, `previewUrl`, `stylesheets`, `load: () => import(...)`). Neither pack frames, arrangements, skins, nor fonts are statically imported by the entry script. Installing 2 or 20 packs keeps runtime client download strictly **O(1)** (only the active pack downloads).
  - **Server (uncommitted generated file in `apps/api/`):** `scripts/modules.mjs` reads static metadata (`id`, `name`, `palettes`) directly from `interfaces/*/package.json` and emits pure data constants—the server never imports client pack code.
- **Font isolation, embedded entries & cover renderer:** `@fontsource-variable/*` moves out of `apps/web/src/main.tsx` and `apps/web/src/embed.tsx` into the Google pack's stylesheet bundle. Both `main.tsx` and `embed.tsx` boot through the same pack loader; `apps/web/src/navigation.test.ts` moves or parameterizes so AC11 holds cleanly; `pnpm build:render` (`vite.render.config.ts` / `services/covers`) remains self-contained and neutral light-paper regardless of the organization's active pack or theme.
- **Zero-waterfall boot, multi-org cache & self-healing stability:**
  1. `index.html` includes a `<meta name="ow-pack-anchor">` placed after `base.css` and before module CSS, plus a tiny synchronous inline script in `<head>` that reads the browser's cached pack/theme/palette (keyed by organization scope with a last-used fallback so multi-org users do not stomp caches across organizations), verifies the pack id against the build's `installedPacks` allowlist (**self-healing stale cache** if a pack was uninstalled), applies `data-theme`, `data-palette`, `color-scheme`, and `<meta name="theme-color">`, and starts fetching the pack's `<link rel="stylesheet">` **in parallel before main JS parses**.
  2. Before sign-in (guest, public, sign-in pages), the boot reads the deployment's effective pack from the existing unauthenticated **`GET /workspace-api/status`** (`serverStatus()`), adding zero new routes and zero extra round-trips. Local/offline deployments without accounts honor `WORKSPACE_INTERFACE_PACK=<id>` for development and stress testing. After sign-in, boot reconciles with the organization's `workspace.interface.pack` and the user's `workspace.interface.theme`/`palette`; switching organizations (`switchWorkspace`) into an organization wearing a different pack triggers a clean `location.reload()`.
  3. Pack `<link>` and `load()` requests enforce a **3–5s timeout with safe fallback** to the first installed pack / platform own frames so a transient CDN/network failure can never white-screen the app.
- **Live updates & multi-tab sync:**
  - `admin.interface.changed` is registered in the server live channel for active non-guest organization members; open tabs show a **non-blocking, deferrable** reload banner (never stealing focus, never interrupting unsaved drafts or active calls, never hot-swapping layouts in place).
  - Personal `data-theme` and `data-palette` changes broadcast across open tabs via `storage` / `BroadcastChannel` and immediately invoke Univer's `syncEditorTheme` without remounting open editors.

### 4.6 Admin and programs

- **Admin › Account › Interface** (beside Brand): displays installed packs as visual selection cards (using each pack's static `preview` image), lets an organization administrator choose the layout pack (with a confirmation dialog noting the change takes effect for all members on their next reload), and set (and optionally lock) the organization's default color palette (`blue`, `slate`, `emerald`, `plum`), with EN/ZH messages.
- **Capabilities** (full HTTP, MCP, CLI, and Flows parity; audited):
  - `admin.interface.get`: effective pack, default palette (and lock state), source layer, and installed packs (readable by all members).
  - `admin.interface.update`: update organization pack and/or default palette & lock (organization administrators); publishes `admin.interface.changed` in the same transaction.
  - `account.appearance.get` & `account.appearance.update`: read/write the user's `workspace.interface.theme` (`system | light | dark`) and unlocked `workspace.interface.palette`; publishes `account.appearance.changed`.
- **Both databases:** Stored in the existing configuration service (`config_values` / `config_history`)—no new tables or migrations needed.

### 4.7 The Slack pack (Blue default + multi-palette, Light & Dark)

- **Package:** `@open-workspace/interface-slack` in `interfaces/slack/` (`tokens/`, `skin/`, `frames/`, `arrange/`, `preview.png`), zero dependency on `interfaces/google`.
- **Reference:** Slack's web client (`app.slack.com`), surveyed across 44 captures at `1440×900` and `1024×768` (Light, Dark, `Lagoon` Blue, `Gray`, `Jade`, `Aubergine`, menus, modals, search, Canvas, Profile). Written measures and app-by-app differences are committed in `docs/ui/slack/` (zero screenshots committed).
- **Default Blue + Curated Multi-Palette Tokens:**
  - Default palette is **`blue`** (deep ocean-steel chrome `#1D3C5C` in Light / midnight navy `#0F2236` in Dark, modeled on Slack's `Lagoon`), avoiding Slack's purple branding while delivering crisp enterprise contrast.
  - Curated built-in presets via DTCG `palette` modifier (`:root[data-palette="..."]`, ~8–10 override variables per preset, `< 1.5 KB` gzip total):
    1. `blue` (default, dark-blue chrome + translucent steel-blue sidebar in Light; midnight-navy chrome + bright blue selected pill in Dark).
    2. `slate` (modeled on `Gray`: minimalist light-grey chrome + pale sidebar + charcoal selected pill in Light; charcoal chrome + slate sidebar in Dark).
    3. `emerald` (modeled on `Jade`: deep forest chrome + pale mint-tinted sidebar with dark text + deep green selected pill in Light; dark pine chrome + emerald selected pill in Dark).
    4. `plum` (modeled on `Aubergine`: classic deep-plum chrome + translucent plum sidebar in Light; deep plum-black chrome + vibrant plum selected pill in Dark).
  - **Semantic Chrome Roles** (shared contract for Slack AND future Microsoft 365 Suite Bar):

    | Role | Purpose | Dark-sidebar preset (`blue`/`plum` Light) | Light-sidebar preset (`slate`/`emerald` Light) | All presets in Dark |
    | --- | --- | --- | --- | --- |
    | `--ow-color-chrome`, `--ow-color-on-chrome` | `40px` bar + `70px` rail and their icons/text | Deep hue + white | Light grey (`slate`) or deep hue (`emerald`) + paired contrast text | Deep hue-black + crisp light text |
    | `--ow-color-chrome-container`, `--ow-color-on-chrome-container` | Sidebar surface over chrome + nav text | Translucent lighter step + white | Pale tinted surface + dark text | Deep hue-tinted dark surface + muted light text |
    | `--ow-color-chrome-selected`, `--ow-color-on-chrome-selected` | Selected rail/sidebar pill | Pale icy pill + dark text | Deep charcoal/emerald pill + white text | Vibrant hue pill + white text |
    | `--ow-color-chrome-hover` | Hover highlight on chrome/sidebar | Translucent overlay | Subtle tinted hover | Translucent light hover |

  - **Consistent Dark Content Surfaces (verified across all 4 Dark palettes):** Main content sheet stays `#1A1D21`; elevated dialogs, menus, and search overlays step up to `#222529` with `1px` hairline borders and high-contrast coral-rose destructive actions.
  - **Brand Color Math (WCAG AA guaranteed):** When an organization sets `workspace.brand.color`, `--ow-color-chrome` binds to the brand ramp's **dark step (`800` / `900`, luminance `0.0314` / `0.0144`)**, NOT step `600` (which can sit right at the 4.5:1 boundary under white and would fail contrast when lightened for `chrome-container`). `scripts/tokens.test.mjs` verifies all pairs across Light, Dark, all 4 palettes, and the full brand color wheel.
- **Four Canonical Slack Page Templates (covering all 20+ Open Workspace apps):**
  - **S1 (Standard Sidebar + White Sheet):** `40px` bar + `70px` rail + `228–260px` sidebar (`49px` `sidebarHeader`) flush (`0px`) against `6px`-rounded sheet (`49px` `contentHeader` ± `38px` view tabs): Chat, Drive, Office/Media/Sites homes, Meet lobby, Contacts, Calendar, Admin, Decisions, Flows, Account pages.
  - **S2 (Wide Master-Detail):** `70px` rail + `340–380px` wide preview sidebar + detail sheet: Chat DMs, Mail (optional wide mode).
  - **S3 (No-Sidebar Full-Width Sheet, `--no-sidebar`):** `70px` rail + all-4-corner `6px`-rounded full-width sheet (`4px` right/bottom chrome gutter): Notifications (Activity), Groups, Approvals (when tab-driven), Company Home, Forms Home, Requests, Search Results.
  - **S4 (File/Task Sheet + Collapsible Rail):** `40px` bar + collapsible `70px` rail + full-width sheet hosting editor/viewer; outer shell owns `panels` and `account`: Office editors, Drive viewer, Image editor, Sites editor, Forms builder, Flow/Skill files, Meet green room, Admin full-page tasks.
- **B-Class Apps (no Slack counterpart—native Slack styling rules):** Mail, Calendar, Admin, Decisions, Approvals, Forms, Sites/Company Home, and Media map onto S1–S4 using the exact same `49px` headers, `38px` underlined tabs, `6px` radii, `1px` crisp borders, `36px` controls (`28px` compact nav rows), solid primary filter chips, and blue focus halos so no page looks like a reskinned Google holdover.
- **Font:** System stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`) — 0 KB font download, uniform CJK/Latin metrics across all 19 languages.
- **Icons:** Platform Material Symbols (`railIconStyle: "monochrome"` on the rail) and project product marks on light surfaces. Nothing of Slack's.
- **Presentation:** `chat.message: "flat"`.

### 4.8 What Slack's client showed (44-capture survey, 2026-12-13)

Measured on `app.slack.com` at `1440×900` and `1024×768` across Light, Dark, and four themes (`Lagoon` Blue, `Gray`, `Jade`, `Aubergine`):

| Observed | Measured geometry & behavior | Architectural consequence |
| --- | --- | --- |
| Full-width top bar | `.p-ia4_top_nav`, **`40px`** tall across every view; `28px` centered search (`427px` at `1015px`, `643px` at `1440px`); `28×28` AI button `8px` right of search; `26×26` `?` help button `8px` from right edge | `topBar` stays persistent & identical across views; only `barSearch`, `status`/`panels`, and `help` live here |
| Left rail | `.p-tab_rail`, **`70px`** wide; `36×36` workspace badge; `52×68` (`52×80` two-line) buttons with `36×36` icon tiles; bottom `.p-control_strip` has three `36×36` controls spaced `16px` apart | Persistent `rail` in `AppShell`; `railIconStyle: "monochrome"` ensures contrast across all dark/light chrome palettes |
| Chrome gutter & seam | **`4px`** outer chrome margin on right & bottom (`--client-padding: 4px`); **`0px`** flush seam between translucent sidebar and white sheet; `6px` outer corner radii | Exact geometry for `S1`–`S4`; `--no-sidebar` rounds all 4 corners |
| Aligned `49px` headers + `38px` tabs | `.p-ia4_sidebar_header` and `.p-view_header` are both **`49px`** tall; view tabs bar is **`38px`** tall with bottom active underline | Split `barSearch` from `barLeading`/`barNavigation`/`barActions` so Slack builds a crisp `49px` `contentHeader` aligned with `sidebarHeader` |
| Activity has **no sidebar** | `/activity-inbox` collapses sidebar to `0px` (`--no-sidebar`) at both `1015px` and `1440px`, rendering a full-width 4-corner rounded sheet | Directly validates Template **S3** for Notifications, Groups, Company Home, Forms Home, Requests |
| Dual right-pane patterns | **Thread / Profile** splits *inside* the white sheet below `y=127` (`1px` divider, `415px` at `1440px`); **Slackbot AI panel** renders as a **separate `6px`-rounded card** with a **`4px` chrome gap** | Keep Chat Thread & Profile inside `content`; render global `aside` (`PanelHost`) as an independent `4px`-gapped card |
| Narrow desktop response | At `1024×768`, rail stays `70px`, sidebar auto-narrows from `328px` → `228px`; in DMs (`358px` wide sidebar) + Thread at `1015px`, `--primary-collapsed` replaces primary with Thread + `<` Back | Defines exact narrow-desktop collapse priority for `1024–1280px` |
| Own + other messages | Both own and other messages are **left-aligned** with a `36×36` rounded-square avatar in the left gutter; hover bar is a `304×40` white pill anchored top-right | `chat.message: "flat"` must reset `.ch-message.own` right-alignment and unhide `.ch-gutter` |
| Dark controls & 4 palettes | Dark content sheet is consistently **`#1A1D21`** across all 4 palettes; dark modals/menus/search overlays elevate to **`#222529`** with `1px` borders & coral-rose destructive items; `Lagoon` (dark/dark), `Jade` (dark/light), `Gray` (light/light) all share the same token roles | Proves independent `--ow-color-chrome*` and `--ow-color-chrome-container*` pairs handle every palette archetype cleanly |

### 4.9 Left for later on purpose

Each is an additive feature that requires moving zero boundaries:

| Left out | Why not now | How it is added later |
| --- | --- | --- |
| Organization-level presentation overrides | Only one option exists (`chat.message`) | Add `workspace.interface.presentation` setting; components already read `usePresentation` |
| Installation allowlist limiting which installed packs an org may pick | Deployments already select installed packs via `pnpm features` | Add `workspace.interface.packs` at installation scope |
| Global `+` create button on the rail | Product feature rather than layout contract | Add workspace place `create` fed from navigation `create` entries |
| User-resizable sidebar drag handle | Comfort enhancement; layout tracks already use `--ow-sidebar-width` on `.ow-app` | Add optional `resizable` flag to `<PageSurface>` with WAI-ARIA window splitter |
| Pack replacing component renderers | Would regress into per-pack component libraries | Requires a decision record first |
| Live interactive preview in Admin | Static preview images identify packs clearly without dual-pack runtime mounts | Mount preview iframe wearing chosen pack |
| Department/group scope for layout pack | Teams collaborating must see the same layout (section 2) | Add scope to `workspace.interface.pack` definition |
| Density and text size | Theme + palette come first | Token modifier contexts beside `data-theme` and `data-palette` |
| Uniform workspace places on every Google page | Changing omitted Google places alters baseline screens | Follow-up `ui`-labeled PR |
| Unified phone navigation across Meet/Flows/Decisions/Approvals | Each app owns a working phone pattern today | Frame-level phone pattern adopted one app at a time |
| Merging `AppPanels` into `PanelHost` | Visual change to Google overlay panels | Follow-up `ui`-labeled PR |

*(Note: lazy loading of pack JS frames/arrangements is **no longer deferred**—it ships in U8 so O(1) client load holds from day one.)*

### 4.10 Every page, mapped (`main@16595c466`)

All 20 client modules under `modules/*/client/` (`admin`, `approvals`, `automation`, `calendar`, `chat`, `contacts`, `copilot`, `decisions`, `drive`, `forms`, `identity`, `localization`, `mail`, `media`, `meet`, `models`, `notifications`, `office`, `organization`, `sites`) and the platform pages of `platform/client-core`. `todos`, `minutes`, `recording`, `rtc`, `transcription`, `translation` and `knowledge` have no client; `region` and `authorization` pages are contributed to Admin; `models` contributes Admin pages + `MyLearningPage` (`AccountShell`); `localization` contributes Admin `LanguagePacks` + `LanguageAndRegion` (`AccountShell`). U6's first PR re-verifies this table against current `main`.

| App / Module | Page | Mode | Slack Template | Bar today | Sidebar → region | Beside content → region | What U6 changes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Drive | Home, folders, views, search (`Drive.tsx`) | `workspace` | S1 | Own `dr-bar`, custom `help` Quick guide | `dr-side`, phone drawer → `sidebar` | Details dialog | Regions + `helpExtras`; Google frame keeps 56px empty column |
| Drive | File viewer (`Preview.tsx`) | `file` | S4 | Dark `dv-bar`, `AppPanels` for PDFs | — | — | Header stays in content; `100dvh` replaced by frame height |
| Office | Product homes (`ProductHome.tsx`) | `workspace` | S1 | `HomeFrame` + `shellBarFrame` | `ph-drawer` overlay → unchanged inside home frame | — | `HomeFrame` inside `<PageSurface>` |
| Office | All 7 editors (`Editor.tsx`) | `file` | S4 | `EditorFrame` (own `panels`, `account`) | — | SDK comments/history inside editor | Outer shell controls duplicate `panels`/`account`; `60px` offset from var; rAF Univer resize test |
| Media | Home | `workspace` | S1 | `HomeFrame` | Overlay drawer | — | Same as Office home |
| Media | Image editor | `file` | S4 | `EditorFrame` | — | — | Follows container width via `ResizeObserver` |
| Sites | Home | `workspace` | S1 | `HomeFrame` | Overlay drawer | — | Same as Office home |
| Sites | Site editor (`Editor.tsx`) | `file` | S4 | Own `ss-bar` | — | Copilot `PanelHost` → `aside` | Header in content; remove `100dvh` |
| Sites | Published, preview | `immersive` | — | None (`position: fixed; inset: 0`) | — | — | None |
| Sites | Company home (`Company.tsx`) | `workspace` | S3 | `ProductBar` + brand + navigation | — | `companyHome` entries at top of content | `barNavigation`; remove `.ss-company > .ph-bar` and `100dvh` |
| Forms | Home | `workspace` | S3 | `ProductBar` + search | — | — | `barSearch` |
| Forms | Builder, responses, settings | `file` | S4 | Sticky `fm-topbar` + tabs | — | `fm-theme-drawer`, `fm-floating-rail` (`92px`/`112px`) | Sticky offsets from `--ow-frame-top` |
| Forms | Respond | `outside` | — | None | — | — | None |
| Flows | Lists, editor, run (`Flows.tsx`) | `workspace` | S1 | `ProductBar` (+ editor header in content) | `fl-nav` → `sidebar` (phone strip stays) | `fl-side` stays in content | Remove `100dvh` |
| Flows | Flow file | `file` | S4 | `ProductBar` + flow header | — | `fl-side` in content | Frame sizing |
| Automation | Connections (`Connections.tsx`) | `workspace` | S1 | `AccountShell` | `ac-rail` → `sidebar` | — | As every account page |
| Decisions, Approvals | All pages | `workspace` | S1 / S3 | `ProductBar` | `dc-nav`, `ap-nav` → `sidebar` (phone strip stays) | Detail panes stay in `content` | Remove `:not(.ph-bar button)` and `100dvh` |
| Chat | Home, conversation, views, task, agent (`Chat.tsx`) | `workspace` | S1 / S2 | Own `ch-bar`, `AppPanels` in `beforeLauncher`, `AccountMenu` status/quiet hours | `ch-drawer` → `sidebar` | Thread & side panes stay in `content` | Regions + `accountItems`; Google preserves `AppPanels` position |
| Mail | List, message (`WebMail.tsx`) | `workspace` | S1 / S2 | Hand-copied `.ph-bar.ml-bar`, `MailboxMenu` after launcher, `organization={false}` | `ml-nav` → `sidebar` | `ml-ai-panel` → `aside` | Remove copied markup; Google preserves `MailboxMenu` position; `accountItems` |
| Meet | Home, calls (`Meet.tsx`) | `workspace` | S1 | Own `mh-bar` (code field, New meeting, no panels/language) | `mh-rail` → `sidebar` (phone tabs stay) | — | `barNavigation` + `barActions`; remove `100dvh` |
| Meet | Green room (`Room.tsx`) | `file` | S4 | `mg-bar` (mark + account only) | — | `mg-side` in content | Leaves out omitted Google places |
| Meet | In call | `immersive` | — | None (`position: fixed; inset: 0`) | — | `mc-panel` inside call | `MiniCall` stays in `<KeptHost/>`, positioned via `--ow-frame-start` |
| Meet | Recording, minutes, transcript | `workspace` | S1 | `ProductBar` | — | — | Frame sizing |
| Calendar | Grid, search, tasks (`Calendar.tsx`) | `workspace` | S1 | `ProductBar` + navigation; search replaces start | `cal-side` → `sidebar` | Details are popovers | `barLeading` + `barNavigation`; phone `top: 108px` → var; remove `100dvh` |
| Calendar | Booking management | `outside` | — | None | — | — | None |
| Contacts | List, detail (`Contacts.tsx`) | `workspace` | S1 | `ProductBar` + search | `ct-nav` → `sidebar` | Detail in content | Editor `inset: 64px … 272px` → frame vars; remove `:not(.ph-bar button)` |
| Notifications | List, settings | `workspace` | S3 | `ProductBar` | — (tabs in content) | — | Standard `<PageSurface>` |
| Organization | Groups (`GroupsApp.tsx`) | `workspace` | S3 | `ProductBar` + search | — | — | Remove `min-height: 100dvh` |
| Copilot | Page (`Page.tsx`) | `workspace` | S1 / S3 | `ProductBar` | `cp-sources` → `sidebar` (collapsible) | — | Remove `100dvh` |
| Copilot | Skill file | `file` | S4 | `ProductBar` | — | — | Frame sizing |
| Admin | Console & contributed pages (`Admin.tsx`, `models`, `localization`, `region`, `authorization`) | `workspace` | S1 | `ProductBar` + search + drawer | `ad-nav` → `sidebar`; dept tree & dev nav stay in content | — | Remove `.ph-bar-start/.ph-bar-end` selectors & `100dvh` |
| Admin | Full-page task | `file` | S4 | Own `ad-task-bar` | — | — | Header stays in content |
| Identity | Requests (`RequestsPage.tsx`) | `workspace` | S3 | None | — | — | Leaves out all Google places; remove `100dvh` |
| Identity | Platform link & task (`PlatformLinkPage`, `PlatformTaskPage`) | `outside` | — | Own consent card | — | — | None |
| Account pages | Settings (`localization`), security/connect/agents (`identity`), my-learning (`models`), agent (`copilot`) | `workspace` | S1 | `AccountShell`'s `ProductBar` | `ac-rail` → `sidebar`; `lr-nav` stays in content | — | `AccountShell` stops wrapping; becomes `<PageSurface>` sidebar helper |
| Platform | Planned app (`PlannedApp.tsx`) | `workspace` | S3 | `ProductBar` inside `main` | — | — | Bar moves out of `main` into `<PageSurface>` |
| Platform | Help (`HelpCentre.tsx`), Sign-in, Join, Consent, Setup, Onboarding, NoOrganization, Guest/Public, Embed (`embed.tsx`) | `outside` | — | Their own | — | — | No rail/bar; `embed.tsx` adopts dynamic pack loader in U8 |

## 5. Dual-pack regression, Google zero-degradation, and frontend performance gates

No package merges that breaks these gates:

1. **Google baseline before anything moves (U5).** `tests/interface-baseline.spec.ts` captures **10–12 high-signal screens** with `toHaveScreenshot` (fixed clock, animations disabled, volatile times/avatars masked, tight anti-aliasing tolerance, generated via a documented CI Linux container workflow) PLUS a **committed JSON snapshot of computed styles and `getBoundingClientRect` layout geometry** for ~150 named elements across desktop (`1440×900` Light & Dark) and phone (`390×844`). Screens: Home/Drive list & grid + New menu + Share dialog; Docs/Sheets/Slides editor with menu open; Chat conversation + thread + hover bar; Mail inbox + message; Calendar week + event dialog; Admin Brand; Launcher open; Account menu open; Drive & Chat Dark; Drive & Chat phone. A note in [ui/references.md](../ui/references.md) clarifies these are self-captured project baselines, not Google product captures.
2. **Strict baseline rule & the one planned exception.** Every migration PR in U6, U7a, U7b, U8 (except Step 6), and U9 must pass the Google baseline **unchanged**. The **one planned visual update** is U8 Step 6 adding the `theme` / `palette` selector inside Google's Account menu, which carries the `ui` label, shows before/after, updates only the `account-menu-open` snapshot, and requires lead approval.
3. **Existing Google E2E tests pass unchanged.** Because `ui/Select` keeps native `<select>` (`base-select`), all 133 `.selectOption()` tests and the entire existing Google Playwright suite pass without edits (assertions change only if a test coupled to an internal Google CSS class, switching to role/label).
4. **Thorough Slack regression (U9).** With `WORKSPACE_E2E_PACK=slack`:
   - The **entire Playwright E2E suite** passes (AC5).
   - A dedicated Slack regression spec verifies all 4 templates (S1–S4), all 4 palettes (`blue`, `slate`, `emerald`, `plum`) in Light & Dark, custom org brand color contrast, inner Thread vs independent `4px`-gapped `aside` Copilot card, cross-route survival of Copilot `PanelHost` and WebRTC `MiniCall`, `1024×768` narrow desktop, `390×844` phone drawer, `@media print` chrome hiding, Document PiP (`floating`), and `/embed/picker` + `/embed/editor`.
5. **Bundle size & O(1) client load.** Entry script stays within `0.5 KB` gzip of its pre-U5 size (`6.8 KB` gzip on `31639a95c`, budget `100 KB`). Installing additional packs adds only `~50 bytes` of descriptor metadata to the entry script; when Slack is active, network logs show **zero** Google JS, CSS, or font requests.
6. **Frontend performance & stress-test harness (`tests/perf/ui-shell.mts`, built in U8).** Automated benchmarks gate:
   - Cold & warm FCP/LCP for Google (no regression vs pre-U8) and Slack (faster cold load with 0 KB fonts);
   - `data-theme` and `data-palette` switching: `< 16 ms`, `0` React commits, `0` Univer remounts;
   - Sidebar/`aside` drag under heavy DOM (e.g., 1,000+ rendered rows): `≥ 55 FPS` (verifying no `:root` style recalc storm);
   - 50× rapid app route switches: stable JS heap, zero detached-DOM/listener leaks, live `PanelHost` & `KeptHost` continuity.
7. **CI execution model.** Because `.github/scripts/test-shards.mjs` currently shards all discovered tests without diff filtering, U9 adds a lightweight changed-path selector for secondary packs: PRs run full Google E2E + Google baseline, plus either Slack smoke (all 4 templates + editor + pack switch) or full Slack selection when touching `interfaces/`, `platform/client-core/`, or app shells; pushes to `main` and nightly runs execute the **full E2E suite for every installed pack**.

## 6. Order of work

```text
Step 0 (ADR 0107 & docs) ─> U5 Google baseline
                              ├─> U6 Page regions + @layer + U1 color-literal sweep ──┐
                              ├─> U7a Core components (vertical slices) ─> U7b App migration (per app, after U6) ─┐
                              └─> U8 Pack registration, O(1) boot, Admin UI (steps 1-5)                           │
                                    └─> U8 Step 6 (theme/palette in shell, after U6 Step 3) ──────────────────────┴─> U9 Slack pack
U3 Microsoft 365 (Phase 2) needs U6, U7b, U8
```

U6, U7a, and U8 steps 1–5 run in parallel across three lanes once U6 Step 1 & U8 Step 1 settle their contracts; U8 Step 6 (placing `theme`/`palette` in `AccountMenu` and the shell) sequences after U6 Step 3 to avoid merge conflicts on `interface.ts`, `workspace.tsx`, and `AccountMenu.tsx`. U9 starts `docs/ui/slack/` written specs and multi-pack token tooling immediately after U5, and its frames/skin once U6 and U8 merge.

## 7. Packages

Each package follows [AGENTS.md](../../AGENTS.md): one issue, one branch `wp/<id>-<short-name>`, draft PRs opened early, `pnpm verify` green, handover in the PR description confirming section 5 passed.

| Package | PRs (est.) | Lane |
| --- | --- | --- |
| Step 0 | 1 | lead |
| U5 | 1 | lead or any |
| U6 | 15–16 | lane 1 (start to end) |
| U7a | 3–4 | lane 2 (vertical slices) |
| U7b | 7 | lane 2 (after U7a, per app after U6 + 1 PR for remaining `MaterialButton` sweep) |
| U8 | 7 | lane 3 (steps 1–5 parallel with U6; step 6 after U6 step 3) |
| U9 | 6 | lane 3 (after U6, U7b, U8) |

### Step 0: Decision record and roadmap (lead)

- Write `docs/decisions/0107-interface-packs-slack-and-organization-choice.md` (next free number on `31639a95c`, as `0106-search-replicas.md` already exists): records all 11 points of section 2, alternatives weighed, the [decision 0084](../decisions/0084-phase-1-boundary.md) Phase-1 amendment and decision-stage exception (approved by owner **before** U5–U9 start), and §5.1 justifications for all three new settings (`workspace.interface.pack`, `workspace.interface.theme`, `workspace.interface.palette`).
- Update [interface.md](interface.md), [interfaces/README.md](../../interfaces/README.md), [interfaces/PLAN.md](../../interfaces/PLAN.md), [roadmap.md](../roadmap.md), and [docs/README.md](../README.md).
- Open **six** work-package issues (`U5`, `U6`, `U7a`, `U7b`, `U8`, `U9`) labeled `wp`, `area:`, and `agent:`.

### U5: The Google pack's visual and geometric baseline

```text
Package: U5, the Google pack's visual and geometric baseline
Parts: tests/interface-baseline.spec.ts (new + committed snapshots), package.json (test:baseline script), .github/workflows (snapshot generation workflow_dispatch), docs/ui/references.md (self-baseline note)
Read first: AGENTS.md, interfaces/AGENTS.md, section 5 of this document, tests/design-tokens.spec.ts, tests/support/workspace.ts
Requirements: MOD-01, MOD-02
Contracts: none
Must pass: passes twice in a row in Linux CI unchanged; a negative unit/verification check proves mutating one radius/color token fails the snapshot
Do not: change any application code or stylesheet; capture any Google product
Needs: Step 0
Deliver: one PR from wp/u5-interface-baseline
```

Steps:
1. Audit `tests/support/workspace.ts` seeding helpers and add any deterministic seed needed for the 10–12 baseline screens of section 5 point 1.
2. Stabilize captures (fixed clock, animations off, masked timestamps/remote avatars, tight AA tolerance) and implement the ~150-element computed-style + `getBoundingClientRect` JSON probe.
3. Add `pnpm test:baseline` and a documented Linux CI workflow/script to regenerate baselines (`--update-snapshots`) so macOS developers never commit mismatched font renders.
4. Prove regression detection by logging a negative check in the handover.

### U6: Two-tier page regions, `@layer` cascade, and U1 color-literal cleanup

```text
Package: U6, two-tier page regions and CSS cascade foundation
Parts: platform/client-core (workspace.tsx, frames/, ProductBar, AccountShell, shell.tsx, panels.tsx, kept.tsx CSS hook, base.css @layer & print, skin.ts, i18n interface.*), interfaces/google (AppShell/PageSurface frame, Google skin in @layer), every module client in section 4.10 and their CSS (regions, 100dvh, fixed offsets, 348 color literals)
Read first: AGENTS.md, interfaces/AGENTS.md, platform/client-core README/DESIGN/PLAN, interfaces/DESIGN.md, sections 4.2, 4.3, 4.10 and 5
Requirements: MOD-01, MOD-02, EXT-02
Contracts: Persistent AppShell + declarative PageSurfaceProps (modes, barLeading, barSearch, barNavigation, barActions, helpExtras, sidebarHeader, sidebar, aside, accountItems), InterfacePack.capabilities, @layer order, scoped .ow-app geometry vars (settled in PR 1)
Must pass: section 5 Google baseline unchanged; all existing E2E tests unchanged; AC15; a test-only pack in tests/ putting rail on left, search in top bar, navigation/actions in contentHeader, and aside as a card renders every workspace/file page without touching apps, preserves live Copilot PanelHost and MiniCall across route transitions, and leaves immersive/outside untouched
Do not: put KeptHost inside WorkspacePage; put AppShell inside individual Page components; add a rail prop to EditorFrameProps; alter Google's visible layout or bar ordering; add a shipped pack
Needs: U5
Deliver: ~15–16 small PRs from wp/u6-page-regions in the order below
```

Steps:
1. **Contracts & `@layer` foundation:** Define `AppShell`, `PageSurfaceProps`, `InterfacePack.capabilities`, shared `interface.*` i18n keys, `@layer` order + `@media print` chrome hiding in `base.css`, shared editor shell base rules moved into `client-core`, and Google's `AppShell`/`PageSurface` reproducing today's exact layout. Re-verify section 4.10 against `main`.
2. **Persistent outer shell & drag-perf fix:** Mount `AppShell` once in `WorkspacePage` above routes; keep `<KeptHost/>` outside `WorkspacePage` reading `--ow-frame-start`; move `PanelHost`'s `--side-panel-width` off `:root` onto `.ow-app` with rAF-batched resizing.
3. **Split `AppsLauncher` & `AccountMenu`:** Split into `apps`, `panels`, `status`, `help` (with `helpExtras`); add `accountItems` to `AccountMenu`; add `theme` place hook.
4. **Unwrap `AccountShell`:** Convert account pages' `ac-rail` into `<PageSurface sidebar={...}>`.
5. **Migrate `ProductBar` pages (3–4 PRs of ~5 apps each):** Convert to `<PageSurface>` with `barLeading`/`barSearch`/`barNavigation`, replace `100dvh` and fixed bar offsets with frame vars, remove `.ph-bar-*` / `> .ph-bar` / `:not(.ph-bar button)` selectors.
6. **Migrate custom-bar apps (4 PRs: Chat, Drive, Mail, Meet):** Move bars into regions while Google frame preserves exact `MailboxMenu`, Chat `AppPanels`, Drive `helpExtras`, and 56px Drive column.
7. **Migrate `file` pages (1–2 PRs):** Office editors, Drive viewer, Image editor, Sites editor, Forms builder (sticky `92px`/`112px` → vars), Flow/Skill files, Meet green room, Admin tasks. Honor `capabilities.fileFrameOwnsWorkspacePlaces` in `Editor.tsx`. Test Univer Doc/Sheet/Slide redraw on rAF-batched container resize.
8. **U1 color-literal cleanup (1–2 PRs):** Replace all 348 hardcoded color literals in `modules/*/client/*.css` with `--ow-*` tokens and add a `pnpm check` guardrail against new color literals, `100dvh`, and fixed bar offsets.
9. **Test-pack E2E proof:** Verify cross-route `PanelHost`/`MiniCall` survival and region relocation via test pack; close the `.ph-bar-*` Open item in [interfaces/DESIGN.md](../../interfaces/DESIGN.md#open).

### U7a & U7b: One performance-first component layer and full `MaterialButton` removal

```text
Package: U7a (components) and U7b (app migration & @material/web removal)
Parts: U7a: platform/client-core/src/ui/* (per-component subpath exports), skin.ts & skin.test.ts, interfaces/google/skin (@layer ow-components), scripts raw-control check; U7b: shell, Chat, Drive, Mail, Calendar, home, plus the 5 modules with remaining MaterialButton usages, root package.json & docs/licenses.md
Read first: AGENTS.md, interfaces/AGENTS.md, platform/client-core README/DESIGN/PLAN, sections 4.3 and 5, Base UI installed type declarations
Requirements: MOD-01, MOD-02, EXT-02
Contracts: per-component props, subpath exports, and skin anatomy (settled per vertical slice in U7a)
Must pass: section 5 Google baseline unchanged on every PR; all 133 .selectOption() E2E tests and full Google suite unchanged; raw-control counts monotonically decrease; keyboard/a11y tests for every component; @material/web completely removed at end of U7b
Do not: add another component library; replace native <select> with a non-native combobox for standard form selects; create a single ui barrel that bloats the entry script
Needs: U5; each U7b app PR needs U6 to have moved that app
Deliver: U7a (3–4 PRs from wp/u7a-component-layer), U7b (7 PRs from wp/u7b-component-migration)
```

U7a steps (vertical slices):
1. Core form & action slice (`Button`, `IconButton`, `TextField`, `TextArea`, native `Select` with `base-select`, `Radio`, `Switch`, `Checkbox`) with per-component subpath exports, `skin.ts` entries, Google skin matching today's pixels, and raw-control check initialized.
2. Overlay & menu slice (`Dialog`, `Popover`, `Menu`, `Tooltip`, `Snackbar`, `Banner`) on Base UI with a11y/keyboard tests.
3. Navigation & data-display slice (`Tabs`, `NavItem`, `ListItem`, `Chip`, `Badge`, `Card`).

U7b steps (7 PRs):
1–6. Migrate **shell** (launcher, account menu, panels), **Chat**, **Drive**, **Mail**, **Calendar**, and **home** (one PR each; drop redundant app CSS rules and lower recorded raw-control counts).
7. **One-shot `MaterialButton` sweep:** Replace the remaining 12 `MaterialButton` usages across `meet`, `copilot`, `decisions`, `notifications`, and `sites`, delete `MaterialButton.tsx`, and remove `@material/web` plus the unused `lucide-react` dependency from root `package.json` and [licenses.md](../licenses.md).

### U8: Independent pack installation, O(1) dynamic boot, multi-palette theme, and Admin UI

```text
Package: U8, pack registration, O(1) loading, Admin choice, and personal appearance
Parts: platform/client-core (interface.ts, boot, brand.ts, AccountMenu.tsx, live sync), apps/web (main.tsx, embed.tsx, navigation.test.ts, generated interfaces.ts), index.html (<meta name="ow-pack-anchor"> + inline cache boot), scripts/features.mjs, scripts/modules.mjs, scripts/boundaries.mjs (verify strictness), platform/server-core (config settings), modules/admin (server capabilities/events/live channel + Admin Interface page), modules/identity or account appearance server capabilities, modules/chat/client (chat.message presentation option), interfaces/google (registration, separate CSS/fonts, preview.png), tests/perf/ui-shell.mts (new), apps/cli
Read first: AGENTS.md, interfaces/AGENTS.md, modules/admin README/DESIGN/PLAN, decision 0074, modules/admin/server/brand.ts, sections 4.1, 4.4, 4.5, 4.6, 5
Requirements: MOD-01, MOD-02, EXT-01, EXT-10
Contracts: workspace.interface.{pack,theme,palette}, admin.interface.{get,update,changed}, account.appearance.{get,update,changed}, PackDescriptor with lazy load(), InterfacePack.presentation & preview (settled in PR 1)
Must pass: Google baseline unchanged on steps 1–5 & 7; explicit ui-approved single snapshot update on step 6 (AccountMenu theme/palette); AC2, AC3, AC4, AC9, AC10, AC11, AC14, AC16, AC17 verified with a test pack on SQLite & PostgreSQL over HTTP and MCP
Do not: allow pack-to-pack dependencies; statically bundle pack frames/fonts into entry script; add a new unauthenticated route (reuse GET /workspace-api/status); offer dept/group/user scope for layout pack; build the Slack pack
Needs: U5 (steps 1–5 parallel with U6); step 6 needs U6 step 3
Deliver: 7 PRs from wp/u8-pack-choice
```

Steps (one PR each):
1. **Registration & `pnpm features`:** Extend `scripts/features.mjs` for `interfaces/*`; extend `scripts/modules.mjs` to emit client lazy `PackDescriptor[]` (`apps/web/src/interfaces.ts`) and server pure-data installed pack list (zero client imports on server). Register `interfaces/google`; move `@fontsource-variable/*` into Google pack; decouple `main.tsx`, `embed.tsx`, and `navigation.test.ts`; add AC11 check in `pnpm check`.
2. **O(1) zero-waterfall boot & perf harness:** Add `<meta name="ow-pack-anchor">` + tiny inline cache/allowlist-validating `<link>` bootstrap in `index.html`; add 3–5s load timeout + fallback; serve deployment pack via existing `GET /workspace-api/status`; build `tests/perf/ui-shell.mts` and verify Google cold/warm FCP & entry size (`≤ 7.3 KB` gzip).
3. **Settings, capabilities, live channel & audit:** Implement `workspace.interface.{pack,theme,palette}`, `admin.interface.{get,update,changed}` (with live-channel broadcast to org members), and `account.appearance.{get,update,changed}` over HTTP, MCP, CLI, and Flows on SQLite & PostgreSQL.
4. **Admin › Account › Interface:** Build the pack + default palette selector page (with optional org palette lock, static pack previews, EN/ZH messages, following existing Admin page standards in [docs/ui/admin.md](../ui/admin.md)).
5. **Presentation options:** Implement manifest declaration, `InterfacePack.presentation` install validation, `usePresentation`, and Chat's `chat.message` (`bubble` default; `flat` resets `.ch-message.own` to left-aligned + visible `36px` `.ch-gutter` + top-right hover bar).
6. **Personal theme & palette (`ui`-labeled PR):** Wire `theme` (`system | light | dark`) and unlocked `palette` switcher into `AccountMenu` (Google) and shell `theme` place, with multi-tab `storage`/`BroadcastChannel` sync + Univer `syncEditorTheme` + EN/ZH messages + single `account-menu-open` baseline update.
7. **Multi-pack E2E harness:** Support `WORKSPACE_E2E_PACK=<id>` Playwright project and verify test-pack switching, reload notice on `admin.interface.changed`, stale cache self-healing, PiP, print, and embed.

### U9: The Slack pack (Blue default + multi-palette, full dual-pack regression)

```text
Package: U9, the Slack pack
Parts: interfaces/slack (new, standalone), docs/ui/slack (new written specs, zero screenshots), docs/ui/references.md, interfaces/tools/tokens.mjs & scripts/tokens.test.mjs (multi-pack refactor + chrome roles), interfaces/google/tokens (chrome role mappings), CI (.github/workflows + changed-path secondary-pack runner)
Read first: AGENTS.md, interfaces/AGENTS.md, interfaces/README.md and DESIGN.md, docs/ui/references.md, sections 4.7, 4.8 and 5
Requirements: MOD-01, MOD-02, EXT-01, EXT-10
Contracts: U6, U7, U8 contracts; nothing new
Must pass: section 5 Google baseline unchanged; AC1 to AC17 all green; standalone Slack-only install works (AC3)
Do not: copy Slack's marks, icons, sounds, illustrations or texts; depend on interfaces/google; change any module to suit Slack; commit any Slack screenshot to git
Needs: U6, U7b (all 7 PRs), U8
Deliver: 6 PRs from wp/u9-slack-pack
```

Steps (one PR each):
1. **Written specifications (`docs/ui/slack/`):** Transcribe measures, S1–S4 templates, 4 palette specs (`blue`, `slate`, `emerald`, `plum`), and A/B-class app styling blueprints from the 44 local captures into committed English markdown (zero PNGs committed). Can start right after U5.
2. **Multi-pack token tooling & chrome roles:** Refactor `interfaces/tools/tokens.mjs` and `scripts/tokens.test.mjs` to iterate all packs & palettes; add `--ow-color-chrome*` roles with Google baseline-preserving mappings; build Slack's `tokens/` with `blue` default + `slate`/`emerald`/`plum` Light/Dark presets + dark-step (`800`/`900`) brand color math; verify 100% WCAG AA pass across all 4 palettes and full brand wheel.
3. **Slack skin (`@layer`):** Build `controls.css`, `shell.css`, `home.css`, component skins, and lazy `skin.parts` (including `#1A1D21` dark sheets, `#222529` dark dialogs/menus, `6px` radii, `1px` borders, solid primary filter chips, blue focus halos).
4. **Slack frames & arrangement:** Build `AppShell` (`40px` bar, `70px` rail with monochrome icons, collapsible rail in `file` mode, `4px`-gapped `aside` card), `PageSurface` (S1/S2/S3/S4, aligned `49px` headers, `38px` tabs, `1024px` auto-narrowing & `--primary-collapsed`), `HomeFrame`, thin `EditorFrame` (omitting duplicated `panels`/`account`), and rail `arrange.navigation`.
5. **Registration & CI dual-pack regression:** Register `interfaces/slack` (`preview.png`, `openWorkspace.interface`), verify standalone Slack-only build via `pnpm features`, add PR path-based Slack E2E selection + full multi-pack matrix on `main`/nightly, and pass full `WORKSPACE_E2E_PACK=slack` E2E suite.
6. **Visual walk-through & performance verification:** Side-by-side comparison against the 44 captures with differences documented in `docs/ui/slack/`, plus `tests/perf/ui-shell.mts` passing for both Google and Slack.

## 8. Acceptance of the whole

Each is an automated test or check, named in the handover of the package that makes it pass.

| Id | Scenario | Passes when |
| --- | --- | --- |
| AC1 | Google pack is unchanged | U5 screenshots, computed styles, and bounding-box snapshots match pre-U5 `main` (with only the single `ui`-approved `account-menu-open` update from U8 step 6); all existing Google E2E tests pass unedited; entry script stays within `+0.5 KB` gzip |
| AC2 | Organization administrator chooses Slack | Every member of that organization wears Slack on next load; another organization on the same installation keeps Google |
| AC3 | Independently installable packs | A deployment installing only Google refuses Slack with reason over HTTP/MCP and hides it in Admin; a deployment installing only Slack builds and passes E2E with zero dependency on `interfaces/google` |
| AC4 | Layout pack cannot be changed below organization | No UI offers per-person layout switching; configuration service refuses `user`, `department`, or `group` writes to `workspace.interface.pack` |
| AC5 | Everything works in Slack's layout | The full Playwright E2E suite passes with `WORKSPACE_E2E_PACK=slack` |
| AC6 | The rail & four templates | With Slack worn, `70px` monochrome-icon rail stands beside S1/S2/S3/S4 pages, lists only permitted apps, collapses beside `file` pages and remembers state on that device, places `theme` and `account` at its foot, truncates >2-line names with tooltip, and uses the phone drawer at `390×844` |
| AC7 | Chat presentation | With Slack worn, all messages (including own) render left-aligned flat rows with `36px` avatars and top-right hover bar; with Google worn, bubbles and right-aligned own messages stay unchanged; undeclared pack presentation values are refused at install |
| AC8 | Multi-palette & brand over Slack | Default `blue` plus `slate`, `emerald`, and `plum` presets work in Light and Dark (`workspace.interface.palette`, org-lockable); an organization brand color maps its dark step (`800`/`900`) to `--ow-color-chrome` and passes WCAG 4.5:1 across the entire brand wheel in Light and Dark |
| AC9 | Live pack change | Open tabs receive `admin.interface.changed` and offer a reload banner; change is recorded in audit log |
| AC10 | O(1) client load & zero flash | With Slack worn, the first rendered frame is already Slack (no FOUC), and network logs show **zero** Google JS chunks, CSS files, or font downloads |
| AC11 | Modules do not know the pack | No runtime file under `modules/` or `platform/client-core/src/` names a pack id (checked in `pnpm check`); `embed.tsx` and `main.tsx` hold zero hardcoded pack imports |
| AC12 | Controls & tokens stay clean | Raw-control check passes with counts lowered, `@material/web` is removed, and the 348 module CSS color literals + `100dvh`/fixed-offset checks pass |
| AC13 | Documents are right | `docs/ui/slack/` holds written measures and differences (zero screenshots committed); [interface.md](interface.md), [interfaces/DESIGN.md](../../interfaces/DESIGN.md), architecture "Today", roadmap, and [decision 0107](../decisions/0107-interface-packs-slack-and-organization-choice.md) match built code |
| AC14 | Both databases | All interface and appearance settings/capabilities pass tests on SQLite and PostgreSQL over HTTP, MCP, CLI, and Flows |
| AC15 | Every page declares a mode | TypeScript enforces `mode` on every signed-in page; every `workspace` and `file` page shows Slack's rail/bar, while `immersive` and `outside` show neither |
| AC16 | Frontend performance & live persistence | `tests/perf/ui-shell.mts` passes: Google FCP/LCP unregressed, Slack cold load has 0 KB fonts, theme/palette switch `< 16 ms` with 0 React commits, sidebar/`aside` drag `≥ 55 FPS` under heavy DOM, and 50× route switches show no memory leak while keeping Copilot `PanelHost` and `MiniCall` alive |
| AC17 | Production stability & cross-surface parity | Stale/uninstalled cached pack self-heals to default; org-scoped cache & `switchWorkspace` cleanly reload across differing-pack organizations; CSS load timeout falls back without white-screen; `<meta name="theme-color">` and `:root` `color-scheme` track active pack/theme/palette; `@media print` hides shell chrome; `pnpm build:render`, Document PiP (`floating`), `/embed/picker`, `/embed/editor`, RTL (`direction.test.ts`), and multi-tab theme/palette sync all pass on both packs |

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| U6 and U7b touch many apps while other work lands | Small per-app PRs rebased daily; U7b touches an app only after U6 merges it; U1 color-literal sweep runs as isolated CSS PRs |
| Screenshot baselines flake across platforms | Generated and run only in Linux CI container; 10–12 focused screens with tight AA tolerance; computed-style + bounding-box JSON carries primary precision |
| Async `<link>` or lazy `loadSkinPart` CSS arrives out of order | Canonical `@layer` cascade in `base.css` + fixed `<meta name="ow-pack-anchor">` make precedence 100% deterministic |
| Dragging sidebar/`aside` stutters on heavy pages | Dynamic width variables scoped to `.ow-app` (never `:root`), rAF-batched Univer redraw, `contain: layout style` on tracks, gated by `tests/perf/ui-shell.mts` |
| Cold-start CSS waterfall slows FCP | Synchronous inline cache `<link>` in `index.html` `<head>` starts fetch before JS parses; pre-sign-in pack rides existing `GET /workspace-api/status` |
| Stale cache or failed CSS causes white screen | Boot validates cached pack against `installedPacks` allowlist and enforces 3–5s timeout with safe fallback |
| Base UI `Select` breaks 133 E2E tests & inflates DOM | `ui/Select` keeps native `<select>` + `appearance: base-select`; Base UI `Popover`/`Menu` used only for multi-select/rich pickers |
| Slack pack drifts into changing modules or depending on Google | Strict `boundaries.mjs`, AC11 check, shared editor base in `client-core`, standalone Slack-only CI verification |
| Phase 1 scope grows | [Decision 0107](../decisions/0107-interface-packs-slack-and-organization-choice.md) explicitly bounds Phase 1; optional features remain in section 4.9 |

## 10. Open

- **Owner approval in Step 0:** Recorded in [decision 0107](../decisions/0107-interface-packs-slack-and-organization-choice.md) (decision-stage exception under [decision 0084](../decisions/0084-phase-1-boundary.md)).
- **Additional Chat presentation options:** Whether Chat later adds channel-header view tabs (Messages / Files / Canvas) or composer layout options is deferred until after U9 ships.
- **Microsoft 365 (U3, Phase 2):** Implements the `EditorArrangement` `"ribbon"` mode and top-left Waffle Suite Bar on top of the contracts and `--ow-color-chrome*` roles established here.
