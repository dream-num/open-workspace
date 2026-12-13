# Interface packs

What the workspace looks like and where its commands sit, as packages that can be exchanged: tokens, skin, arrangement and frames. The default interface keeps its tokens in `google/tokens/`. Its [Google icon palette](../docs/ui/google-icon-palette.md) is the design reference for this pack.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | U1 to U9, in the [roadmap](../docs/roadmap.md) ([decision 0107](../docs/decisions/0107-interface-packs-slack-and-organization-choice.md)) |
| Requirements | MOD-01, MOD-02, EXT-01, EXT-02, EXT-10 |
| Read first | [A replaceable interface](../docs/design/interface.md), [the default client's reference](../docs/ui/README.md) |
| Depends on | `platform/client-core` |
| Today | Two standalone interface packs are installed independently via `pnpm features` (`openWorkspace.interface`): Google (`interfaces/google/`, default, U2) and Slack (`interfaces/slack/`, Blue default + `slate`/`emerald`/`plum` Light/Dark presets, zero Google fonts, U9). Both implement `InterfacePack` (`platform/client-core/src/interface.ts`) with zero inter-pack dependency and load lazily on demand (`bundle.ts` + Vite-injected `<head>` stylesheet manifest, `O(1)` client download, `7.6 KB` gzip entry script). Every signed-in page declares its `mode` (`workspace`, `file`, `immersive`, `outside`) inside the active pack's persistent outer `AppShell` and `<PageSurface>` regions (U6), keeping Copilot `PanelHost` and `MiniCall` alive across navigation with `.ow-app`-scoped resize variables (`60.9` / `61.2` FPS under 1,200 rows) and canonical `@layer` cascade ordering. Shared headless UI primitives (`platform/client-core/src/ui/*` per-component subpaths) pair Base UI with native `<select>` + `appearance: base-select`, with `@material/web` and unused `lucide-react` removed (U7a/U7b). All module stylesheets carry zero hardcoded color literals, and `interfaces/tools/tokens.mjs` enforces 48 WCAG 2.2 AA text and chrome contrast pairs across Google, all 4 Slack palettes (Light & Dark), and the entire brand color wheel (`scripts/tokens.test.mjs`). Organization administrators choose the installed pack and default/locked palette in Admin › Account › Interface (`admin.interface.*`, live `admin.interface.changed`), while members set personal theme (`system`/`light`/`dark`) and unlocked palette via `admin.appearance.*` and the Appearance menu (U8). |

## Owns

- One directory per pack: `google/` (default) and `slack/` (standalone)
- The token sets, and the check that their text can be read
- Each pack's skin, arrangement and frames

## Offers to others

- An `InterfacePack` that `apps/web` installs; a deployment may install more than one
- The token set as CSS custom properties and as the engine's theme
- The contexts a brand chooses among, and what follows a brand's color (`brandContexts`, `brandFollowers` in `tools/tokens.mjs`)

## Multi-skin extension contract

Every interface pack lives in `interfaces/<pack>/` as a workspace package (`@open-workspace/interface-<pack>`) implementing `InterfacePack` (`platform/client-core/src/interface.ts`, `INTERFACE_CONTRACT = 1`). Modules never branch on which pack is active: swapping from `google` (Google Workspace Material Design 3) to a future `microsoft365` (Fluent UI 2) or `slack` pack replaces only the pack package while keeping every module, capability, command, and E2E test intact.

### Required pack surface

| Layer | Pack entry | Contract enforced |
| --- | --- | --- |
| **Tokens** | `tokens/*.tokens.json` -> `tokens.css` & `tokens.ts` | Exposes all semantic `--ow-*` custom properties (including `--ow-color-chrome*` shell roles) for `light` (`:root`), `dark` (`:root[data-theme="dark"]`), and optional multi-palette contexts (`data-palette`), plus brand contexts `shape` (`soft`, `square`) and `font` (`system`, `serif`), and primary ramp steps `--ow-palette-primary-{50..900}` & neutral ramp `--ow-palette-neutral-{0..1000}` for Univer's live `themeFromTokens` bridge. All 48 text/chrome contrast pairs must pass WCAG 2.2 AA (>= 4.5:1) in light, dark, every palette, and across the brand color wheel (`scripts/tokens.test.mjs`). |
| **Skin** | `skin/controls.css`, `skin/shell.css`, `skin/home.css`, plus lazy `skin.parts` (`editor`, `sharing`, `people`, `panels`, `embed`, `voice`, `knowledge`) | Styles ONLY native form elements (via zero-specificity `:where(...)` rules in `controls.css`, excluding `.univer-mount *` / `[class*="univer-"]`) and the class names/attributes listed in `skinClasses` / `skinAttributes` (`platform/client-core/src/skin.ts`). Must use logical RTL-safe CSS properties (`direction.test.ts`) and read all colors, fonts, radii and control heights from `--ow-*` tokens (`interfaces/tools/tokens.mjs`). |
| **Frames** | `frames/ShellBarFrame.tsx`, `EditorFrame.tsx`, `HomeFrame.tsx` | Receives named place slots (`frames/places.ts`) and preserves the root landmarks (`ph-bar`, `editor-shell`, `ph-file-home`, `data-print-restricted`) without touching business logic or mounting engines directly. |
| **Arrangement** | `arrange/navigation.ts`, optional `arrange.editor` | Reorders or regroups offered navigation entries and editor commands by id without defining new commands or altering permissions. |

### How future packs map onto the same `--ow-*` token contract

| Token family | `interfaces/google` (GM3) | `interfaces/slack` (Slack, built in U9) | Future `interfaces/microsoft365` (Fluent UI 2, U3) |
| --- | --- | --- | --- |
| Primary & neutral ramps (`--ow-palette-primary-*`, `--ow-palette-neutral-*`) | Google Blue (`#0b57d0` / `#a8c7fa` dark), cool tonal neutrals (`#f8fafd`, `#f0f4f9`, `#131314`) — automatically bridged into Univer via `syncEditorTheme` | Slack Blue (`#1264a3` / `#1d9bd1` dark), ocean Blue default chrome (`#1d3c5c` / `#0f2236` dark) + `slate`/`emerald`/`plum` Light/Dark presets | Fluent Brand Blue (`#0f6cbd` / `#479ef5` dark), Fluent neutral grey ladder (`#fafafa`, `#f5f5f5`, `#1f1f1f`) |
| Surface container ladder (`--ow-color-surface-container-{lowest..highest}`) | Five tonal blue-grey steps (`#ffffff`..`#dde3ea` light; `#0e0e0e`..`#333537` dark) | Crisp `#ffffff` / `#1a1d21` rounded canvas card inside a `4px` chrome gutter beside a flush tinted sidebar | Fluent Neutral Background 1–6 layers with subtle 1px stroke borders |
| Semantic radii (`--ow-radius-{xs,sm,md,lg,xl,full}`) | GM3 generous radii (`4px`, `8px`, `12px`, `16px`, `28px`, `9999px`) | Slack balanced radii (`4px`, `6px`, `8px`, `12px`, `16px`, `9999px`) | Fluent crisp radii (`2px`, `4px`, `6px`, `8px`, `12px`, `9999px`) |
| Typography (`--ow-font-family-{display,body,mono}`) | `Google Sans Variable` / `Roboto Variable` (scoped to `interfaces/google`) | System UI sans stack (`0 KB` web fonts downloaded) | `Segoe UI Variable` / `Segoe UI` / system sans |
| Focus ring & motion (`--ow-color-focus-ring`, `--ow-motion-*`) | 2px `--ow-color-primary`, `150ms`/`250ms`/`350ms` Material standard easing | Blue halo ring (`#1264a3`), snappy `120ms`/`200ms` transitions | Dual-stroke dark/light focus outline, Fluent accelerate/decelerate curves |
| Form controls (`skin/controls.css`) | GM3 outlined 40px fields, `base-select` dropdowns, 18px checkboxes, 20px radios, 44×26 pill switches | Slack 36px rounded inputs, clean crisp checkboxes, `base-select` dropdowns & switches | Fluent bottom-accented inputs, 32px compact controls, Fluent chevron dropdowns & toggle pills |
| Editor & shell layout (`frames/`, `arrange/`) | Two-row Google title + menu bar + 40px pill toolbar | `40px` centered-search bar + `70px` monochrome left rail (collapsible in `file` mode) + `S1`–`S4` sheets + `4px`-gapped `aside` card | Microsoft 365 command ribbon (`arrange.editor`) + compact title bar |

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| U1 | The semantic token set; the stylesheets and the Univer theme take every color, font, radius and control height from it; a dark set; the contrast check | done (final module CSS color-literal sweep completed in U6; 48 contrast pairs across `google` and `slack`) |
| U2 | Commands apart from their arrangement; the three frames; today's interface as the pack `google` | done: the contract (`skin.parts` for lazy component skins included), the command catalog with its check, the three frames with their places, the skin's list with its check, Google's frames, shell, home and chunk-loaded component stylesheets, and Google's arrangement of the launcher, product home drawer and Drive's sidebar and New menu are built and verified in Chrome with unchanged E2E tests |
| U3 | Microsoft 365 pack (Fluent UI 2 ribbon + top-left waffle Suite Bar), building on U6, U7b, and U8 | planned (Phase 2) |
| U4 | A company's brand as organization configuration, with its page in Admin | done: name, logo, mark, color, font, corner shape and navigation links. Dark-step brand chrome binding added in U9 for tinted-chrome packs |
| U5 | Google pack visual screenshots and computed-style/geometry baseline | done (`tests/interface-baseline.spec.ts` + `tests/interface-baseline.styles.json`, `pnpm test:baseline`) |
| U6 | Two-tier page regions (`AppShell` + `<PageSurface>`), CSS `@layer` cascade, scoped drag vars, and full U1 color-literal sweep | done (all 20+ workspace/file pages migrated, 0 module CSS color literals, `:not(.ph-bar button)` removed) |
| U7a | Performance-first component layer (`ui/*` subpaths, Base UI + native `<select>` with `base-select`) | done (19 per-component subpath exports, `scripts/ui-controls.test.mjs`) |
| U7b | Core app migration to component layer + full `@material/web` and unused `lucide-react` removal | done (all 18 `MaterialButton` usages migrated; `@material/web` & `lucide-react` removed from workspace) |
| U8 | Independent `pnpm features` pack install, O(1) lazy boot, `workspace.interface.{pack,theme,palette}`, Admin Interface UI, `account.appearance.*`, `chat.message`, `tests/perf/ui-shell.mts` | done (verified on SQLite & PostgreSQL over HTTP/MCP, `7.6 KB` gzip entry, Google `60.9 FPS` / Slack `61.2 FPS`, `< 6 ms` theme/palette switch) |
| U9 | Standalone Slack pack (`interfaces/slack`, Blue default + multi-palette Light/Dark, multi-pack token tooling, `docs/ui/slack/`) | done (standalone Slack-only build verified, `0` Google fonts/CSS/JS downloaded, 48 contrast pairs pass across all 4 palettes & brand wheel, Slack & Google E2E suites green) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- See [AGENTS.md](AGENTS.md)
