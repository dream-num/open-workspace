# Interface packs

What the workspace looks like and where its commands sit, as packages that can be exchanged: tokens, skin, arrangement and frames. The default interface keeps its tokens in `google/tokens/`. Its [Google icon palette](../docs/ui/google-icon-palette.md) is the design reference for this pack.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | U1 to U9, in the [roadmap](../docs/roadmap.md) ([decision 0107](../docs/decisions/0107-interface-packs-slack-and-organization-choice.md)) |
| Requirements | MOD-01, MOD-02, EXT-01, EXT-02, EXT-10 |
| Read first | [A replaceable interface](../docs/design/interface.md), [the default client's reference](../docs/ui/README.md) |
| Depends on | `platform/client-core` |
| Today | The default client installs the light and dark token contexts from `google/`, including the GM3 surface container ladder, semantic status roles (`primary`, `secondary`, `success`, `warning`, `tertiary`, `error` / `on-error`), semantic radius aliases (`xs`/`sm`/`md`/`lg`/`xl`/`full`), focus-ring, avatar palette, and motion tokens checked across 45 WCAG AA contrast pairs in light and dark. The shell, product home pages, Drive, editor controls, global form controls (`controls.css`), side panels, embedded surfaces, voice input, Office dialogs, and module stylesheets consume them, as do the Univer live theme bridge and render page. The default client installs this folder's pack `google` (`google/index.ts`, U2) before the first page draws: it names the contract it was built for and its token contexts (`google/tokens.ts`), and brings Google's frames (`google/frames/`: the products' bar, the editors' title bar, the editors' home page), Google's skin (`google/skin/controls.css`, `shell.css`, `home.css`, loaded after the client core's `base.css`, plus the seven chunk-loaded component skins in `skin.parts`: `editor.css`, `sharing.css`, `people.css`, `panels.css`, `embed.css`, `voice.css` and `knowledge.css`, loaded lazily alongside their component chunks via `loadSkinPart`) and Google's navigation (`google/arrange/navigation.ts`: the launcher's apps then the organization's links, the home page's drawer of apps that make files, the page's actions and Drive, and Drive's side navigation and New menu). All of it is built against `platform/client-core`: the editors' commands are a catalog apart from their arrangement (`ui/arrange.ts`), which a pack may replace per kind of file; the navigation's entries apart from their arrangement (`navigation.ts`); the bar, the editor and the home are frames with named places (`frames/places.ts`), and the client core's own frames draw the places without a layout; the components' class names are the skin's contract (`skin.ts`), checked over the client core's stylesheets and every pack's `skin/`, as the direction check is. The menus and toolbars are declared, in Google's order, in `modules/office/client/*.menus.ts`. An organization's brand is worn over the pack (U4): its color replaces the primary ramp as custom properties while the page runs, and its corner shape and font are contexts of the token set (`shape`: soft, square; `font`: system, serif), named on the root element; the pack is checked against every color a brand may hold (`scripts/tokens.test.mjs`). The brand itself is the organization's configuration, set in Admin › Account › Brand ([modules/admin](../modules/admin/README.md)). |

## Owns

- One directory per pack: `google/` first, the default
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
| **Tokens** | `tokens/*.tokens.json` -> `tokens.css` & `tokens.ts` | Exposes all semantic `--ow-*` custom properties for `light` (`:root`) and `dark` (`:root[data-theme="dark"]`), plus brand contexts `shape` (`soft`, `square`) and `font` (`system`, `serif`), and primary ramp steps `--ow-palette-primary-{50..900}` & neutral ramp `--ow-palette-neutral-{0..1000}` for Univer's live `themeFromTokens` bridge. All 45 text/surface contrast pairs must pass WCAG 2.2 AA (>= 4.5:1) in light, dark, and across the brand color wheel (`scripts/tokens.test.mjs`). |
| **Skin** | `skin/controls.css`, `skin/shell.css`, `skin/home.css`, plus lazy `skin.parts` (`editor`, `sharing`, `people`, `panels`, `embed`, `voice`, `knowledge`) | Styles ONLY native form elements (via zero-specificity `:where(...)` rules in `controls.css`, excluding `.univer-mount *` / `[class*="univer-"]`) and the class names/attributes listed in `skinClasses` / `skinAttributes` (`platform/client-core/src/skin.ts`). Must use logical RTL-safe CSS properties (`direction.test.ts`) and read all colors, fonts, radii and control heights from `--ow-*` tokens (`interfaces/tools/tokens.mjs`). |
| **Frames** | `frames/ShellBarFrame.tsx`, `EditorFrame.tsx`, `HomeFrame.tsx` | Receives named place slots (`frames/places.ts`) and preserves the root landmarks (`ph-bar`, `editor-shell`, `ph-file-home`, `data-print-restricted`) without touching business logic or mounting engines directly. |
| **Arrangement** | `arrange/navigation.ts`, optional `arrange.editor` | Reorders or regroups offered navigation entries and editor commands by id without defining new commands or altering permissions. |

### How future packs map onto the same `--ow-*` token contract

| Token family | `interfaces/google` (GM3) | Future `interfaces/microsoft365` (Fluent UI 2) | Future `interfaces/slack` (Slack) |
| --- | --- | --- | --- |
| Primary & neutral ramps (`--ow-palette-primary-*`, `--ow-palette-neutral-*`) | Google Blue (`#0b57d0` / `#a8c7fa` dark), cool tonal neutrals (`#f8fafd`, `#f0f4f9`, `#131314`) — automatically bridged into Univer via `syncEditorTheme` | Fluent Brand Blue (`#0f6cbd` / `#479ef5` dark), Fluent neutral grey ladder (`#fafafa`, `#f5f5f5`, `#1f1f1f`) | Slack Blue (`#1264a3` / `#1d9bd1` dark), Aubergine/charcoal chrome surfaces |
| Surface container ladder (`--ow-color-surface-container-{lowest..highest}`) | Five tonal blue-grey steps (`#ffffff`..`#dde3ea` light; `#0e0e0e`..`#333537` dark) | Fluent Neutral Background 1–6 layers with subtle 1px stroke borders | Crisp white/charcoal workspace canvas beside high-contrast sidebar rail |
| Semantic radii (`--ow-radius-{xs,sm,md,lg,xl,full}`) | GM3 generous radii (`4px`, `8px`, `12px`, `16px`, `28px`, `9999px`) | Fluent crisp radii (`2px`, `4px`, `6px`, `8px`, `12px`, `9999px`) | Slack balanced radii (`4px`, `6px`, `8px`, `12px`, `16px`, `9999px`) |
| Typography (`--ow-font-family-{display,body,mono}`) | `Google Sans Variable` / `Roboto Variable` | `Segoe UI Variable` / `Segoe UI` / system sans | `Lato` / system UI sans |
| Focus ring & motion (`--ow-color-focus-ring`, `--ow-motion-*`) | 2px `--ow-color-primary`, `150ms`/`250ms`/`350ms` Material standard easing | Dual-stroke dark/light focus outline, Fluent accelerate/decelerate curves | Blue halo ring (`#1264a3`), snappy `120ms`/`200ms` transitions |
| Form controls (`skin/controls.css`) | GM3 outlined 40px fields, `base-select` dropdowns, 18px checkboxes, 20px radios, 44×26 pill switches | Fluent bottom-accented inputs, 32px compact controls, Fluent chevron dropdowns & toggle pills | Slack 36px rounded inputs, clean crisp checkboxes & switches |
| Editor & shell layout (`frames/`, `arrange/`) | Two-row Google title + menu bar + 40px pill toolbar | Microsoft 365 command ribbon (`arrange.editor`) + compact title bar | Left workspace/channel rail shell frame + compact utility bar |

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| U1 | The semantic token set; the stylesheets and the Univer theme take every color, font, radius and control height from it; a dark set; the contrast check | in progress |
| U2 | Commands apart from their arrangement; the three frames; today's interface as the pack `google` | done: the contract (`skin.parts` for lazy component skins included), the command catalog with its check, the three frames with their places, the skin's list with its check, Google's frames, shell, home and chunk-loaded component stylesheets, and Google's arrangement of the launcher, product home drawer and Drive's sidebar and New menu are built and verified in Chrome with unchanged E2E tests and a 4.3 KB gzip entry script |
| U3 | Microsoft 365 pack (Fluent UI 2 ribbon + top-left waffle Suite Bar), building on U6, U7b, and U8 | planned (Phase 2) |
| U4 | A company's brand as organization configuration, with its page in Admin | done: name, logo, mark, color, font, corner shape and navigation links. The sign-in page, a density, light or dark by default, and reordering or hiding the workspace's own entries are not part of it (the last is U2's arrangement) |
| U5 | Google pack visual screenshots and computed-style/geometry baseline | in progress |
| U6 | Two-tier page regions (`AppShell` + `<PageSurface>`), CSS `@layer` cascade, scoped drag vars, and full U1 color-literal sweep | in progress |
| U7a | Performance-first component layer (`ui/*` subpaths, Base UI + native `<select>` with `base-select`) | in progress |
| U7b | Core app migration to component layer + full `@material/web` and unused `lucide-react` removal | in progress |
| U8 | Independent `pnpm features` pack install, O(1) lazy boot, `workspace.interface.{pack,theme,palette}`, Admin Interface UI, `account.appearance.*`, `chat.message`, `tests/perf/ui-shell.mts` | in progress |
| U9 | Standalone Slack pack (`interfaces/slack`, Blue default + multi-palette Light/Dark, multi-pack token tooling, `docs/ui/slack/`) | in progress |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- See [AGENTS.md](AGENTS.md)
