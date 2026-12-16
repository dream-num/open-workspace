# A replaceable interface

*Answers MOD-01, MOD-02, EXT-01, EXT-02 and EXT-10, and the owner's direction of 2026-11-20: the workspace must be able to wear more than one interface, and a company must be able to make it its own.*

The [architecture](../architecture.md#18-the-default-client) says the interface is replaceable and the backend never assumes it. This document says what "replaceable" is made of on the client: which parts of the interface can change, what stays the same underneath, and how far a company can go with configuration, with a package, and with a client of its own. It is a target. [Section 10](#10-today) says where the code stands.

## 1. Four things that are not the same thing

What a person sees is put together from four layers. Each can change without the one below it knowing.

| Layer | What it is | Example of a change |
| --- | --- | --- |
| Tokens | Named values: color, type, shape, spacing, density, elevation, motion | A company's blue; a dark mode; a compact density |
| Skin | How the components look: the stylesheet over the components' stable class names | Square buttons with borders where Google's are round and flat |
| Arrangement | Which command appears where: menus, toolbars, navigation, what a home page shows | A ribbon with tabs where Google has a menu bar and one toolbar |
| Frames | How a screen is laid out: the application shell, the editor shell, the home page | Navigation on the left as a rail; the file's title in a different bar |

Under all four, and never part of an interface:

- **Commands.** What can be done, declared once by the app that does it: an id, a label, an icon, what it runs, when it is available and why not. An interface places commands; it does not define them.
- **The editor.** Univer, or any other engine, mounted into a node the frame gives it and spoken to through `EditorSession`. A frame never reaches into the engine.
- **Capabilities and permission.** What the person may do comes from the server with each resource. An interface shows it. Hiding an entry forbids nothing, and showing one allows nothing.

```mermaid
flowchart TB
    subgraph Pack["An interface pack"]
        Frames["Frames: shell, editor shell, home"]
        Arrangement["Arrangement: menus, toolbars, navigation"]
        Skin["Skin: the components' stylesheet"]
        Tokens["Tokens: color, type, shape, spacing"]
    end
    Brand["A company's brand: configuration, no code"] --> Tokens
    Brand --> Arrangement
    Commands["Commands, declared by each app"] --> Arrangement
    Components["Components: behavior without a look"] --> Skin
    Frames --> Mount["The editor's node"]
    Mount --> Engine["Univer or another engine, through EditorSession"]
    Tokens --> Theme["The engine's own theme"]
    Theme --> Engine
    Capabilities["Capabilities, from the server with each resource"] --> Arrangement
```

## 2. The interface pack

A pack is a package that brings some or all of the four layers. The default pack is Google's look, the one measured in [ui/](../ui/README.md). The second pack follows Microsoft 365, and it is a second package: choosing between them changes no app and no module.

A sketch of the shape, not a published interface:

```ts
interface InterfacePack {
  id: string;                      // "google"
  name: string;
  version: string;
  contract: number;                // the version of this interface it was built for; checked at start
  tokens: { light: TokenSet; dark?: TokenSet; compact?: Partial<TokenSet> };
  skin: () => Promise<unknown>;    // loads the stylesheet for the components' class names
  icons?: IconSet;                 // the default set when absent
  frames?: {                       // the default frames when absent
    shell?: ComponentType<ShellFrameProps>;
    editor?: ComponentType<EditorFrameProps>;
    home?: ComponentType<HomeFrameProps>;
  };
  arrange?: {                      // each app's own arrangement when absent
    menus?(kind: string, commands: CommandCatalog): MenuGroup[];
    toolbar?(kind: string, commands: CommandCatalog): ToolbarEntry[];
    navigation?(place: NavigationPlace, entries: NavigationEntry[], own: string[]): string[] | undefined;
  };
}
```

What a pack may not do:

- Hold business logic, call the server other than through the client the platform gives it, or keep state that is not about the interface.
- Define a command, a capability or a permission. A command the pack does not place stays reachable through the search box of the menus and through its shortcut.
- Bring texts of its own beyond its name. Texts stay keys in the dictionaries.
- Break the budget of the first script, or drop what the acceptance tests check through roles and labels: every pack passes the same tests.

## 3. Tokens

One set of names, written once, and everything that has a color reads it.

- **Three tiers.** A palette (the ramps a brand has), semantic names that say what a value is for (`surface`, `on-surface`, `primary`, `outline`, `control-height`, `radius-control`), and a few names per component where a pack needs them. Stylesheets use the semantic tier. The names say what a value is for, not which company it came from.
- **One source.** A token set is a file in the format of the Design Tokens Community Group, whose first stable version is 2025.10; light, dark and compact are contexts of one set, in the way its resolver module describes. It is a community report and not a W3C standard, and it is what design tools read and write.
- **Three readers.** From one token set come the CSS custom properties of the page, the theme object of the engine (for Univer its `primary` and `gray` ramps, so the canvas, the cell editor and the SDK's own panels follow), and the theme the render page draws covers with.
- **Checked.** A token set whose text does not stand out enough from its background (WCAG 2.2, level AA) is refused: at build time for a pack, on saving for a company's brand.

## 4. Components and skins

The components keep their behavior and lose their look. Behavior comes from a headless kit (Base UI today): roles, the keyboard, focus, overlays. Each component has stable class names and data attributes, and that list is the contract a skin is written against. A skin is a stylesheet over that contract that uses tokens.

A measure that differs from pack to pack is a token: the height of a control, a radius, the spacing scale. A measure that is the skin's own business stays a number in the skin, as the measured numbers of the Google skin do.

## 5. Arrangement

An app declares its commands and offers a default arrangement of them. Today the default is Google's order, and the two are written in one file per editor; they are separated so that the arrangement can be replaced and the commands cannot be lost.

- A pack may arrange the commands of a kind of file differently: as a ribbon, as a shorter toolbar, as one screen for a kiosk.
- A company may adjust an arrangement without code: hide entries, reorder the navigation, add links to its own systems. That is configuration, checked against the command catalog, and stored for the organization.
- An arrangement that names a command that does not exist is reported at start and the entry is left out. An arrangement never decides whether a command is available: that is the command's own answer, with its reason.

## 6. Frames

A frame is a layout with named places. The platform fills the places; the frame decides where they are.

| Frame | Is given | Decides |
| --- | --- | --- |
| Shell | The launcher, search, the account menu, the navigation entries, the page of the current app | Where each of them is, and what is collapsed on a small screen |
| Editor | The title and its actions, the save state, the menus, the toolbar, the side panels, and the node the editor is mounted into | Bars, tabs or a ribbon; where panels dock |
| Home | The templates, the recent files, the search | Their order and form |

The editor's node and the `EditorSession` are not the frame's to change. What an embedded editor shows ([MOD-02](../architecture.md#18-the-default-client)) is an editor frame with fewer places filled.

## 7. The engine's own interface

Inside an editor there are three kinds of interface, and they are replaced in different ways.

| Part | Whose it is | How a pack changes it |
| --- | --- | --- |
| The canvas: cells, pages, slides | The engine | Through the theme made from the tokens |
| The engine's own panels, dialogs, context menus and cell editor | The engine | Through the theme. Where that is not enough, the part is replaced by a component of the workspace that works through the engine's public API |
| Menus, toolbars, title bar, side panels of the workspace | The workspace | Fully: skin, arrangement and frame |

Changing a library's source is the last resort, needs a decision record, and has to hold with the rule that only public releases are used ([decision 0005](../decisions/0005-public-releases-only.md)). An editor that is not Univer, such as an image editor built here, gets the same tokens as CSS custom properties and sits in the same frame.

## 8. How far a company can go

Three steps, matching the three kinds of extension the architecture keeps apart ([section 13](../architecture.md#13-extensibility)).

| Step | A company does it by | It can change | Kept |
| --- | --- | --- | --- |
| Brand | Settings in Admin, with a preview. No code | Name, logo, the brand color (the ramp is worked out from it), font, corner shape, density, light or dark by default, navigation entries, which apps and entries show, the sign-in page | Per organization, as configuration |
| Pack | A package installed with the deployment | Everything in sections 3 to 6 | In the deployment; an organization chooses among the installed packs |
| Client of its own | The public client API and the embedded entries | Everything on the screen | Outside the workspace's client |

**Who chooses** ([decision 0107](../decisions/0107-interface-packs-slack-and-organization-choice.md), superseding 2026-11-20). The deployment installs packs independently (`pnpm features`). An organization's administrator chooses which installed layout pack the organization wears so collaborating teams share one spatial layout; a person changes only comfort settings (`workspace.interface.theme` for light/dark and, unless locked by the organization, `workspace.interface.palette` for the color preset).

**Which comes second** ([decision 0107](../decisions/0107-interface-packs-slack-and-organization-choice.md), superseding 2026-11-20). The second pack follows Slack's layout (with a default Blue palette plus curated Light/Dark presets) in Phase 1, proving the full two-tier page region contract. Microsoft 365 (U3, with command ribbons and a top-left waffle Suite Bar) stays in Phase 2 and builds on U6, U7b, and U8. See [interface-packs.md](interface-packs.md).

A brand is applied while the page runs, as custom properties over the pack's tokens, so it needs no build. A value a brand may not set is not offered: a company can make the product its own, and cannot make it unreadable.

## 9. Rules

1. Nothing in an interface grants or removes a permission.
2. A pack names its reference. The Google pack follows [ui/](../ui/README.md); another pack records its own measures in its own folder and copies nobody's marks.
3. Every pack passes the same acceptance tests. Tests find things by role and label, never by a class name of one skin.
4. The first script stays within its budget with any pack.
5. A pack states the contract version it was built for, and one built for another version is refused at start with the reason.
6. Layout uses logical directions, so a right-to-left language needs a dictionary and not a new skin.

## 10. Today

Two standalone interface packs are implemented and independently installable via `pnpm features`: Google (`interfaces/google`, default, U2) and Slack (`interfaces/slack`, Blue default + `slate`/`emerald`/`plum` Light/Dark presets, zero Google fonts, U9). Both implement the pack contract (`platform/client-core/src/interface.ts`) with zero inter-pack dependency, and `apps/web` loads only the active pack's lazy `bundle.ts` plus its Vite-injected `<head>` stylesheet manifest (`O(1)` client load, `7.6 KB` gzip entry script).

- **Tokens (U1, U8, U9):** Pure DTCG JSON token contexts in `interfaces/<pack>/tokens/` drive every stylesheet, Univer's live theme bridge, and the cover render page. All module client stylesheets have zero hardcoded color literals, and `interfaces/tools/tokens.mjs` verifies 48 WCAG 2.2 AA text and chrome contrast pairs across Light, Dark, every palette, and the entire brand color wheel (`scripts/tokens.test.mjs`).
- **Regions & Cascade (U6):** Every signed-in page declares its `mode` (`workspace`, `file`, `immersive`, `outside`) and renders inside the active pack's persistent outer `AppShell` and declarative `<PageSurface>` regions, keeping `PanelHost` (Copilot) and `MiniCall` alive across navigation. `base.css` establishes canonical `@layer` ordering, and `--ow-aside-width` / `--side-panel-width` scope to `.ow-app` for 60 FPS resizing.
- **Components (U7a, U7b):** Shared headless UI primitives (`platform/client-core/src/ui/*` per-component subpaths) pair Base UI with native `<select>` + CSS `appearance: base-select`; `@material/web` and unused `lucide-react` are removed.
- **Arrangement & Presentation (U2, U8, U9):** Menus and toolbars are data (`platform/client-core/src/ui/menu.ts`, `modules/office/client/*.menus.ts`); `ui/arrange.ts` builds the command catalog and menu search. Navigation is arranged per pack (`interfaces/google/arrange/navigation.ts`, `interfaces/slack/arrange/navigation.ts`). Presentation options (`chat.message: "bubble" | "flat"`) let packs switch layout-coupled rendering modes without branching modules on pack ids (enforced by `scripts/interface-isolation.mjs` in `pnpm check`).
- **Organization choice & personal appearance (U8):** Organization administrators choose the layout pack and default/locked palette in Admin › Account › Interface (`workspace.interface.pack`, `workspace.interface.palette`, `admin.interface.*`, live `admin.interface.changed`), while every member sets personal `workspace.interface.theme` and unlocked palette via `admin.appearance.*` and the account/rail Appearance menu.
- **Brand (U4, U9):** An organization's name, product name, shared light and dark logos, per-location overrides, color, font, corner shape and navigation links (`workspace.brand.*`) layer over any active pack — mapping dark brand ramp steps (`800`/`900`) to `--ow-color-chrome` on tinted-chrome packs while keeping every contrast pair readable.

## 11. Order of work

| Package | Delivers | Needs |
| --- | --- | --- |
| U1 Tokens | The semantic token set; every color, font, radius and control height in the four stylesheets and in the Univer theme comes from it; a dark set to prove it; the contrast check | Nothing. It changes stylesheets only and can run beside W1 |
| U2 The Google pack | Commands apart from their arrangement; the three frames with their places; today's interface as the first `InterfacePack` | W1 |
| U3 A second pack | A pack that follows Microsoft 365, with a ribbon where Google has a menu bar and one toolbar, and a top-left waffle Suite Bar | U6, U7b, U8 |
| U4 Brand | A company's brand as organization configuration, with its page in Admin | W6 |
| U5 Google baseline | Visual screenshots, computed styles, and bounding-box geometry snapshots guarding the Google pack | Nothing |
| U6 Page regions & `@layer` | Persistent outer `AppShell` + declarative `<PageSurface>`, CSS `@layer`, scoped drag vars, and full U1 color-literal cleanup | U5 |
| U7a & U7b Component layer | Performance-first headless components (Base UI + native `<select>` with `base-select`), core app migration, and full `@material/web` removal | U5, U6 |
| U8 Pack choice & O(1) boot | Independent `pnpm features` pack install, lazy O(1) loader, `workspace.interface.{pack,theme,palette}`, Admin Interface UI, `account.appearance.*`, `chat.message`, and `tests/perf/ui-shell.mts` | U5, U6 |
| U9 Slack pack | Standalone `@open-workspace/interface-slack` (default Blue + `slate`/`emerald`/`plum` Light/Dark), multi-pack tokens, `docs/ui/slack/`, and full dual-pack E2E | U6, U7b, U8 |

## Open

- Check the remaining Drive and editor shell styles against the reference when U1 continues. The Univer theme adapter supplies palette ramps. Authored content, SDK-owned fonts and geometry, and colors the SDK panels define independently of those ramps are outside that adapter.
