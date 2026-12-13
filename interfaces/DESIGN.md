# Interface packs: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The reasons and the four layers are in [A replaceable interface](../docs/design/interface.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`interfaces/<pack>/`, one package each (`@open-workspace/interface-<pack>`): `tokens/` (pure DTCG JSON token contexts with zero CSS functions), `tokens.css`, `tokens.ts`, `skin/` (layered stylesheets over `skin.ts` class names), `arrange/` (arrangements per kind of file, and navigation), `frames/` (`AppShell`, `PageSurface`, `ShellBarFrame`, `EditorFrame`, `HomeFrame`), `index.ts` (the `InterfacePack`), `bundle.ts` (the dynamic pack bundle entry loaded lazily at boot), and `preview.svg`. `interfaces/tools/tokens.mjs` auto-discovers every pack, resolves multi-palette Light/Dark contexts, builds custom properties (including dark-step `[data-brand-color]` chrome bindings for tinted-chrome packs), enforces WCAG 2.2 AA across 48 text and chrome contrast pairs, and checks migrated stylesheets. Today both `google/` (default, GM3) and `slack/` (standalone, Blue default + `slate`/`emerald`/`plum` Light/Dark, zero Google fonts) implement the contract independently and register via `pnpm features` (`openWorkspace.interface` in each pack's `package.json`).

## Contracts

`InterfacePack` is defined in `platform/client-core/src/interface.ts` (U2), which is what a pack is built against: its id, name and version, the `INTERFACE_CONTRACT` it was built for, its reference, its token stylesheet and contexts, and optionally its skin's stylesheets, its icon set declaration and overrides (`icons`), its frames (`bar`, `editor`, `home`, with the places of `frames/places.ts`), its arrangement of each editor's commands (`arrange.editor`) and of the navigation (`arrange.navigation`). The token functions below are still a sketch of the shape, not a published interface.

```ts
// A token set after its contexts are resolved: what the page and the engines read.
interface ResolvedTokens {
  color: Record<SemanticColor, string>;          // surface, on-surface, primary, on-primary, outline, error, …
  ramp: { primary: Ramp; neutral: Ramp };        // 50 to 900, for engines that want a ramp
  type: { family: string; mono: string; scale: Record<TypeStep, { size: number; line: number; weight: number }> };
  shape: { radiusControl: number; radiusSurface: number };
  size: { control: number; bar: number; unit: number };
  elevation: Record<"menu" | "dialog" | "card", string>;
}

function customProperties(tokens: ResolvedTokens): string;       // the :root block
function univerTheme(tokens: ResolvedTokens): UniverTheme;       // primary and gray ramps and what else the SDK reads
function unreadable(tokens: ResolvedTokens): { pair: string; ratio: number }[];   // empty when every pair passes
```

## How it works

- A page has one pack and, over it, at most one brand. The pack's tokens become custom properties on the root; the brand's values are written over them while the page runs.
- Light, dark and compact are contexts of one token set. Switching one changes custom properties and hands the engine its new theme; nothing is mounted again.
- A component's class names and data attributes are listed in `platform/client-core`. A skin that styles a name that is not in the list fails the check, so a skin cannot come to depend on how a component happens to be built.
- An arrangement is data (`EditorArrangement`: menus of placements, toolbar and actions by command id). When an editor opens, the platform reads its declared menus and tools into a catalog, asks the pack's `arrange.editor(kind, catalog, own)` and leaves out, with a warning in the console, what names a command that is not there. Without an answer the editor's own arrangement stands untouched. The search of the menus finds every declared command whatever the arrangement.
- The navigation is arranged in the same way (`navigation.ts`). A place that navigates offers its entries: the launcher the apps this person is offered and the organization's links, the drawer of a home page the apps that make files, the page's own actions and the home app, Drive's side navigation (`files`) its views and extension links, and Drive's New menu (`create`) its actions and creatable file kinds. Each entry has an id (`app:<id>`, `link:<id>`, `action:<name>`, `view:<name>`, `kind:<id>`), a type, and optional metadata (`makesFiles`, `home`, `group`). The pack's `arrange.navigation(place, entries, own)` answers their ids in order with `"separator"` between groups; the launcher draws each group as a card (one of the organization's links alone as their named group), the drawer a divider between groups, Drive's side navigation a `.dr-nav-group` per group, and Drive's New menu a separator between groups. What it names that is not offered is left out with a warning; what it leaves out is not drawn there, and stays reachable by its address. Which entries are offered is the platform's and follows who may see what. The pack `google` writes its arrangement so that an app, file kind, view, action or extension installed later finds its group.
- A pack is installed dynamically at boot (`platform/client-core/src/boot.ts` + `apps/web/src/interfaces.ts` generated by `pnpm modules`) before the first page draws, in parallel with an inline `<head>` stylesheet manifest injected by Vite so there is zero render waterfall and zero cross-pack download (`O(1)` client load regardless of how many packs are installed). One built for another contract is refused with the reason, and stale/timed-out pack loads self-heal to the first installed pack without a white screen.
- Every signed-in page declares a `mode` (`workspace`, `file`, `immersive`, or `outside`) and renders inside the active pack's persistent outer `AppShell` and declarative `<PageSurface>` regions (`sidebar`, `toolbar`, `body`, `aside`, `barSearch`), keeping persistent `PanelHost` (Copilot) and `MiniCall` alive across route switches and exposing `--ow-aside-width` / `--side-panel-width` scoped to `.ow-app` rather than `:root`. Every frame preserves the root landmarks (`ph-bar`, `editor-shell` with kind and form factor, `ph-file-home`, `data-print-restricted`). The platform's own frames (`frames/own.tsx`) draw every place in order and lay out nothing.
- A pack's skin uses canonical CSS Cascade Layers (`@layer ow-reset, ow-tokens, ow-base, ow-frame, ow-components, ow-app, ow-utilities`) and loads in two tiers: `skin.stylesheets` (`controls.css`, `shell.css`, `home.css`) are bundled with the active pack's lazy `bundle.ts`, while `skin.parts` (`editor`, `sharing`, `people`, `panels`, `embed`, `voice`, `knowledge`) are dynamic `import()` loaders invoked via `loadSkinPart()` beside each component's chunk, keeping the entry script tiny (`7.6 KB` gzip with both `google` and `slack` installed).
- Presentation options (`InterfacePack.presentation`) let a pack declare layout-coupled rendering modes (such as `chat.message: "flat"` in `slack` vs `"bubble"` in `google`); undeclared values are refused at install time.
- The skin's contract is `skinClasses` and `skinAttributes` in `platform/client-core/src/skin.ts`; `skin.test.ts` refuses a stylesheet of the client core or of a pack's `skin/` that styles another name, and a listed name nothing styles.
- **Icons (`InterfacePack.icons`).** The platform ships Google Material Symbols Outlined (`weight: 400`, `opticalSizes: [20, 24, 48]`, with `FILL=0` outlined paths and `FILL=1` solid paths for active navigation, folders, toggles, status indicators, and product marks) in `@open-workspace/client-core/ui/icons`, which the `google` pack declares as its default (`family: "Material Symbols"`, `style: "outlined"`, `weight: 400`, `opticalSizes: [20, 24, 48]`). Another pack can declare its own icon family and supply an optional `icons.resolve(name)` function that returns a replacement `IconComponent` for any semantic symbol name (for example `"House"`, `"Folder"`, or `"Settings"`). `symbol()` consults `packIcon(name)` at render time, so an alternate pack (such as Microsoft 365) can override symbols without modifying any module.

## Brand

Built in U4. What a brand may hold is decided once, in `platform/server-core/src/config/brand.ts`, and every pack is checked against it, so that the server never needs to know which packs are installed.

- **Color.** The company's color is step 600 of the primary ramp, kept exactly. The other nine steps are its hue in Oklab at a fixed relative luminance and a fixed share of its chroma, the luminance and the shares being those of the default pack's ramp: `#0b57d0` gives the default ramp back, and any other color a ramp of the same weights. Since every step but 600 has a fixed luminance, a pair of steps a pack writes text with has the same contrast whatever the color.
- **What is refused.** Step 600 is the one step whose luminance is the company's. The rule: text in it reads on step 100 of its ramp and white reads on it, 4.5 to 1 (WCAG 2.2, 1.4.3). A color that fails is refused when it is saved, with the ratio measured and the nearest shade of the same hue that passes; nothing is silently replaced. A pack may therefore put the primary color on step 100 or on anything lighter, and white on it; `scripts/tokens.test.mjs` runs the pack's own contrast pairs, in light and dark, over a wheel of colors at the edge of the rule.
- **Shape and font** are modifiers of the token set beside the theme (`theme.resolver.json`), each context a token file that overrides radii or the two interface font stacks. The generated stylesheet has a block per context, `:root[data-shape="square"]`, and the page names the context in effect. A font is a stack of the device's own fonts: none is fetched.
- **What follows the color.** A context that took a step of the ramp as a literal with an alpha, as the hover tint and a switch's track do, follows the brand's ramp through `color-mix` under `:root[data-brand-color]`, which only a branded page matches: an unbranded page keeps the generated values byte for byte.
- **On the page.** `platform/client-core/src/brand.ts` writes the ramp as custom properties on the root element and sets `data-brand-color`, `data-shape` and `data-font`. It is given the brand ready-made by the app that keeps it (`AppManifest.brand`; Admin reads `admin.brand.get`), keeps the last one in the browser so that the next load wears it at once, and reads it again on `admin.brand.changed`. The first script holds no pack and no color arithmetic.

## Interface

The pack `google` follows Google Workspace, as recorded in [docs/ui/](../docs/ui/README.md). The standalone second pack `slack` follows Slack's rail + sidebar + rounded-canvas layout with a Blue default palette and `slate`/`emerald`/`plum` Light/Dark presets, as recorded in [docs/ui/slack/](../docs/ui/slack/README.md) ([decision 0107](../docs/decisions/0107-interface-packs-slack-and-organization-choice.md)). A future third pack (`U3`, Phase 2) will follow Microsoft 365. Each pack names its reference and keeps its written measures in its own folder.

## Open

- ~~The apps' own stylesheets select Google's frame on its inner elements (`.ph-bar-start`, `.ph-bar-end`, `.ph-bar-navigation` in Calendar, Mail, Sites and Localization)~~ — **Resolved in U6**: pages declare regions via `<PageSurface>`, and layout CSS offsets read `--ow-frame-top` / `--ow-frame-start` with zero `:not(.ph-bar button)` selectors.
- ~~A pack's frames are in the first script. Google's are small; a pack with heavier frames would need them loaded with `import()`, which the contract does not offer~~ — **Resolved in U8**: every pack exposes a dynamic `bundle.ts` entry imported on demand at boot with an inline Vite CSS manifest, keeping the entry script at `O(1)` (`7.6 KB` gzip).
- A pack that arranges commands into a menu of its own (a ribbon's tab) needs that menu's name, and a pack brings no texts (docs/design/interface.md, section 2). Today a new menu's label is shown in English unless the editor's namespace has a message for its id
- An organization's own arrangement of the navigation (hiding or reordering the workspace's entries, docs/design/interface.md section 5) would be configuration that the platform applies before the pack, not part of the pack
- An editor registers some commands only once it has grown; a pack's arrangement checked before that warns about a command that comes a moment later

- Whether the token file is written by hand or exported from a design tool
- Which properties of Univer's own panels the theme does not reach; listed in U1
- A brand's own typeface. A brand chooses among the device's fonts today. A typeface of the company's needs its files, which only a deployment can bring (`platform/client-core/src/fonts.ts` registers a deployment's sets); whether an organization may upload font files, and under which license check, is not settled
- Whether a color that fails should rather be adjusted than refused. U4 refuses and offers the nearest readable shade, as [the design](../docs/design/interface.md#3-tokens) says a brand is refused on saving; Material's way, deriving every role from a seed and never showing the seed itself, would accept any color and show none exactly
- An editor that is open when the brand changes keeps its theme until it is opened again: the engine's theme is read from the tokens when the editor mounts
- ~~The pack's own stylesheets outside the four U1 migrated, Admin's among them, still write some colors out, so they do not follow a brand; migrating them is U1's remainder~~ — **Resolved in U6**: every module client stylesheet uses design tokens only, enforced by `scripts/tokens.test.mjs`.
