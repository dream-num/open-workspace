# Interface packs

What the workspace looks like and where its commands sit, as packages that can be exchanged: tokens, skin, arrangement and frames. The default interface keeps its tokens in `google/tokens/`.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | U1 to U4, in the [roadmap](../docs/roadmap.md) |
| Requirements | MOD-01, MOD-02, EXT-01, EXT-02, EXT-10 |
| Read first | [A replaceable interface](../docs/design/interface.md), [the default client's reference](../docs/ui/README.md) |
| Depends on | `platform/client-core` |
| Today | The default client installs the light and dark token contexts from `google/`. The shell, product home pages, Drive, and editor controls consume them, as do the Univer theme and render page. The checker covers all four client stylesheets. Signed-in Drive and Docs comparisons are pending. The menus and toolbars are in `modules/office/client/*.menus.ts`. |

## Owns

- One directory per pack: `google/` first, the default
- The token sets, and the check that their text can be read
- Each pack's skin, arrangement and frames

## Offers to others

- An `InterfacePack` that `apps/web` installs; a deployment may install more than one
- The token set as CSS custom properties and as the engine's theme

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| U1 | The semantic token set; the stylesheets and the Univer theme take every color, font, radius and control height from it; a dark set; the contrast check | in progress |
| U2 | Commands apart from their arrangement; the three frames; today's interface as the pack `google` | planned |
| U3 | A second pack, which follows Microsoft 365; the organization's choice among installed packs, and the person's | planned |
| U4 | A company's brand as organization configuration, with its page in Admin | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- See [AGENTS.md](AGENTS.md)
