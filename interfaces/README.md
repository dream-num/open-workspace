# Interface packs

What the workspace looks like and where its commands sit, as packages that can be exchanged: tokens, skin, arrangement and frames. The default interface keeps its tokens in `google/tokens/`.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | U1 to U4, in the [roadmap](../docs/roadmap.md) |
| Requirements | MOD-01, MOD-02, EXT-01, EXT-02, EXT-10 |
| Read first | [A replaceable interface](../docs/design/interface.md), [the default client's reference](../docs/ui/README.md) |
| Depends on | `platform/client-core` |
| Today | The default client installs the light and dark token contexts from `google/`, including the GM3 surface container ladder, semantic status roles, and motion tokens checked across 41 WCAG AA contrast pairs in light and dark. The shell, product home pages, Drive, editor controls, global form controls (`controls.css`), and module stylesheets consume them, as do the Univer theme and render page. The token checker covers `shell.css`, `home.css`, `controls.css`, `editor.css`, `sharing.css`, `people.css`, `knowledge.css`, and `modules/drive/client/drive.css`. The default client installs this folder's pack `google` (`google/index.ts`, U2) before the first page draws: it names the contract it was built for and its token contexts (`google/tokens.ts`), and brings Google's frames (`google/frames/`: the products' bar, the editors' title bar, the editors' home page), Google's skin (`google/skin/shell.css`, `home.css` and `controls.css`, which the application loads after the client core's `base.css`, plus the seven chunk-loaded component skins in `skin.parts`: `editor.css`, `sharing.css`, `people.css`, `panels.css`, `embed.css`, `voice.css` and `knowledge.css`, loaded lazily alongside their component chunks via `loadSkinPart`) and Google's navigation (`google/arrange/navigation.ts`: the launcher's apps then the organization's links, the home page's drawer of apps that make files, the page's actions and Drive, and Drive's side navigation and New menu). All of it is built against `platform/client-core`: the editors' commands are a catalog apart from their arrangement (`ui/arrange.ts`), which a pack may replace per kind of file; the navigation's entries apart from their arrangement (`navigation.ts`); the bar, the editor and the home are frames with named places (`frames/places.ts`), and the client core's own frames draw the places without a layout; the components' class names are the skin's contract (`skin.ts`), checked over the client core's stylesheets and every pack's `skin/`, as the direction check is. The menus and toolbars are declared, in Google's order, in `modules/office/client/*.menus.ts`. An organization's brand is worn over the pack (U4): its color replaces the primary ramp as custom properties while the page runs, and its corner shape and font are contexts of the token set (`shape`: soft, square; `font`: system, serif), named on the root element; the pack is checked against every color a brand may hold (`scripts/tokens.test.mjs`). The brand itself is the organization's configuration, set in Admin › Account › Brand ([modules/admin](../modules/admin/README.md)). |

## Owns

- One directory per pack: `google/` first, the default
- The token sets, and the check that their text can be read
- Each pack's skin, arrangement and frames

## Offers to others

- An `InterfacePack` that `apps/web` installs; a deployment may install more than one
- The token set as CSS custom properties and as the engine's theme
- The contexts a brand chooses among, and what follows a brand's color (`brandContexts`, `brandFollowers` in `tools/tokens.mjs`)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| U1 | The semantic token set; the stylesheets and the Univer theme take every color, font, radius and control height from it; a dark set; the contrast check | in progress |
| U2 | Commands apart from their arrangement; the three frames; today's interface as the pack `google` | done: the contract (`skin.parts` for lazy component skins included), the command catalog with its check, the three frames with their places, the skin's list with its check, Google's frames, shell, home and chunk-loaded component stylesheets, and Google's arrangement of the launcher, product home drawer and Drive's sidebar and New menu are built and verified in Chrome with unchanged E2E tests and a 4.3 KB gzip entry script |
| U3 | A second pack, which follows Microsoft 365; the organization's choice among installed packs, and the person's | planned |
| U4 | A company's brand as organization configuration, with its page in Admin | done: name, logo, mark, color, font, corner shape and navigation links. The sign-in page, a density, light or dark by default, and reordering or hiding the workspace's own entries are not part of it (the last is U2's arrangement) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- See [AGENTS.md](AGENTS.md)
