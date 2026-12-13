# 0107 Interface packs, organization choice, multi-palette themes, and a Slack pack in Phase 1

Decided on 2026-12-13. Extends [A replaceable interface](../design/interface.md), amends [decision 0084](0084-phase-1-boundary.md) (moving the second interface pack into Phase 1 with an explicit decision-stage exception), and supersedes the owner's 2026-11-20 notes on "Who chooses" and "Which comes second".

## Context

The workspace already wears Google Workspace's look as its first `InterfacePack` (`interfaces/google`, U2), with organization brand overrides (`workspace.brand.*`, U4). To prove that the pack contract genuinely separates layout, components, tokens, and interaction—and to serve organizations accustomed to Slack's rail-and-sheet layout—we need a second layout pack whose spatial geometry differs fundamentally from Google's while keeping the Google pack strictly unregressed, keeping packs independently installable with O(1) client download, and preparing clean contracts for Microsoft 365 (U3, Phase 2) and future native clients (GPUI, iOS SwiftUI, Android Compose).

## Decision

1. **Slack comes second, and in Phase 1.** Slack's full-width top bar + left app rail + optional sidebar + rounded sheet differs most sharply from Google's top-bar layout and proves the region contract while sharing chrome tokens and content-header/command-bar splits with Microsoft 365 (U3, Phase 2).
2. **Decision-stage exception ([decision 0084](0084-phase-1-boundary.md) §5.3).** Interface packs serve every stage of a decision (`notice`, `prepare`, `discuss`, `decide`, `carry out`, `review`) equally; this work is recorded as a horizontal platform exception rather than bound to one stage.
3. **The organization chooses the layout pack; a person chooses comfort settings.**
   - `workspace.interface.pack` (`scopes: ["installation", "organization"]`, default first installed pack / `"google"`): chosen by organization administrators so collaborating teammates see the same spatial layout. Department, group, and user scopes are refused.
   - `workspace.interface.theme` (`scopes: ["user"]`, `"system" | "light" | "dark"`, default `"system"`): personal eye-comfort setting.
   - `workspace.interface.palette` (`scopes: ["organization", "user"]`, `"blue" | "slate" | "emerald" | "plum"`, default `"blue"`): color preset over the active pack's chrome/accent roles in both Light and Dark; organizations may set a default and optionally lock it via the configuration service.
   - **Setting justifications ([decision 0084](0084-phase-1-boundary.md) §5.1):** A single static default cannot serve organizations migrating from Slack vs. Google Workspace, users requiring explicit dark/light mode independent of OS settings, or organizations/users wanting readable color presets without custom CSS.
4. **Two-tier page regions.** A persistent `AppShell` stays mounted above routes in `WorkspacePage` (`banner`, `topBar`, `rail`, `aside`/`PanelHost`), while `<KeptHost/>` stays mounted outside `WorkspacePage` ([decision 0097](0097-the-call-stays-in-the-tab.md)) so streaming Copilot runs and live WebRTC calls never unmount across navigation. Each page declaratively renders `<PageSurface>` (`mode`, `sidebarHeader`, `sidebar`, `barLeading`, `barSearch`, `barNavigation`, `barActions`, `helpExtras`, `accountItems`, `content`), eliminating portal flashes and double renders.
5. **One performance-first headless component layer and deterministic CSS `@layer` cascade.** Base UI provides complex interactive primitives (`Dialog`, `Popover`, `Menu`, `Tooltip`, `Tabs`, `Switch`, `Checkbox`, `MenuBar`, `Toolbar`) exported via per-component subpaths; standard form selects retain native `<select>` styled progressively with CSS `appearance: base-select` (zero extra JS/DOM bloat, preserving all 133 existing Playwright `.selectOption()` tests). `base.css` establishes `@layer ow-reset, ow-tokens, ow-base, ow-controls, ow-components, ow-frame, ow-module, ow-utilities;`. All 18 remaining `MaterialButton` usages migrate in Phase 1 and `@material/web` plus unused `lucide-react` are removed.
6. **Independently installable packs, zero inter-pack dependencies, and O(1) client load.** `pnpm features` selects which `interfaces/*` packages a deployment installs (Google alone, Slack alone, or multiple). Packs depend only on `core`, `intl`, and `client-core` (shared editor shell base styles live in `client-core`). The entry script holds only tiny `PackDescriptor` metadata with dynamic `load: () => import(...)`; Google's `@fontsource-variable/*` fonts move into `interfaces/google`, so wearing Slack downloads zero Google JS, CSS, or fonts. Pre-sign-in deployment pack rides the existing unauthenticated `GET /workspace-api/status` route.
7. **Default Blue + multi-palette Slack pack and dark-step brand math.** The Slack pack defaults to ocean Blue (`blue`, modeled on `Lagoon`) rather than Slack's purple aubergine, alongside `slate`, `emerald`, and `plum` presets in Light and Dark. Organization brand colors bind `--ow-color-chrome` to the brand ramp's dark step (`800`/`900`) so all chrome/sidebar text pairs pass WCAG 2.2 AA (4.5:1) across the entire brand wheel.
8. **One shared local icon set (`Material Symbols`).** Packs share `platform/client-core/src/ui/icons/` (`scripts/icons.mjs`) using `railIconStyle: "monochrome"` on dark chrome rails, reserving `InterfacePack.icons.resolve` for selective overrides only.
9. **Cross-platform hygiene (GPUI, iOS SwiftUI, Android Compose).** DTCG token JSON files stay free of CSS functions, pack metadata stays physically separate from React frames, and server APIs return semantic ids and pre-computed `#rrggbb` ramps only.

## Alternatives

- **Build Microsoft 365 before Slack (refused).** Microsoft 365's top-bar layout would not stress-test a persistent left rail or `contentHeader` split; Slack validates both while its `--ow-color-chrome*` roles and `EditorArrangement` ribbon hook directly serve Microsoft 365 in Phase 2.
- **Let individuals choose layout packs (refused).** Divergent layouts inside one organization complicate onboarding, screen-sharing, and support; comfort settings (`theme`, `palette`) remain personal.
- **One component library per pack or non-native Base UI `<select>` everywhere (refused).** Per-pack libraries fracture accessibility and bundle budgets; replacing all 532 native `<select>` controls would inflate DOM/observer overhead under high load and break 133 existing E2E tests.
- **Allow `interfaces/slack` to depend on `interfaces/google` (refused).** Prevents standalone Slack-only deployments.

## Consequences

- Work packages `U5`, `U6`, `U7a`, `U7b`, `U8`, and `U9` are added under "The interface as a pack" in [docs/roadmap.md](../roadmap.md), and `U3` (Microsoft 365) builds on `U6`, `U7b`, and `U8`.
- Google's visual/geometric baseline (`U5`) gates every PR; only `U8` step 6 updates the single `account-menu-open` snapshot under an explicit `ui` review label.
- Frontend shell performance (`tests/perf/ui-shell.mts`) and dual-pack E2E regression (`WORKSPACE_E2E_PACK=google|slack`) become standing verification gates.
- Detailed execution design and package briefs live in [docs/design/interface-packs.md](../design/interface-packs.md).
