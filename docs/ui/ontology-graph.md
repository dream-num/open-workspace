# Knowledge ontology graph view

UI specification for the interactive ontology graph view in **Admin › Apps › Knowledge** (`modules/admin/client/ontology-graph.tsx`, mounted inside `modules/admin/client/ontology.tsx`, backed by `knowledge.ontology.graph`; BP54 Part D.5).

Google Workspace Admin console does not offer an ontology graph view; this specification follows the Admin console's Material-aligned tokens (`interfaces/google/tokens.css`, [admin.md](admin.md)) and Microsoft Purview / Dataverse schema diagram conventions (source swimlanes, directional relation curves, dashed draft nodes, inspector footer).

## Placement and view switcher

- Rendered at the top of the **Knowledge ontology** region (`<section aria-label="Knowledge ontology">`) in **Admin › Apps › Knowledge**.
- A segmented two-tab bar (`role="tablist"`) switches between:
  - **Graph view** (default): renders the grouped SVG ontology graph above the synchronized term inspector and example search card.
  - **List view**: renders only the compact term selector, metadata summary, and example search card.
- Selecting any node or edge in **Graph view** immediately synchronizes the term inspector below and, for `org.` mappings, opens and highlights that exact term inside **Organization ontology mappings** (the existing draft, preview, publish, and rollback editor).

## Controls toolbar and legend

| Control | Placement | Dimensions & tokens | Behavior |
| --- | --- | --- | --- |
| Source filter (`<select>`) | Toolbar start | Height `40px` (`--ow-control-height-40`), `.ad-input` | Filters nodes and edges to `All sources`, `Core`, any enabled module, or `Organization (org.)` via `knowledge.ontology.graph`. |
| Version filter (`<select>`) | Next to source filter | Height `40px` (`--ow-control-height-40`), `.ad-input` | Selects **Current draft & active** (includes unpublished `org.` drafts and recurring topic suggestions) or any immutable published version `v1..vN`. |
| Zoom & pan controls (`−`, `%`, `+`, `Reset view`) | Toolbar end | Pill buttons height `36px` (`--ow-control-height-36`), `.ad-button` | Zoom range `50%`–`200%` in `15%` steps; pointer drag pans canvas; `Reset view` restores `100%` and `(0, 0)`. |
| Legend strip | Below toolbar | `12px` text (`--ow-font-size-12`), `12px × 12px` swatches, gap `16px` | Identifies Core, Module, Organization (`org.`), and Draft / Suggested draft visual encodings. |

## Swimlane layout and node/edge geometry

| Element | Dimension / spacing | Visual styling & tokens |
| --- | --- | --- |
| Canvas padding | `24px` (`CANVAS_PAD`) | Scrollable bounded viewport (`max-height: 520px`, `border: 1px solid var(--ow-color-outline-variant)`, `border-radius: var(--ow-radius-12)`). |
| Source swimlane column | Width `228px` (`NODE_W 196 + 2 * 16px`), horizontal gap `72px`, top header `44px`, bottom padding `20px` | Rounded container (`rx: 12`), fill `--ow-color-surface-container-low`, `1px` border `--ow-color-outline-variant`. Ordered left-to-right: **Core**, installed **Modules** (alphabetical), **Organization (`org.`)**. |
| Entity type node | `196px × 68px`, vertical gap `22px`, `rx: 10`, left accent bar `6px` | Fill `--ow-color-surface`, `1.5px` stroke. Core accent: `--ow-color-primary`; Module accent: `--ow-color-success`; Organization (`org.`) accent: `--ow-color-tertiary` (all theme-aware in light and dark modes). |
| Draft / suggested draft node | Same `196px × 68px` card | Dashed border (`stroke-dasharray: 6 4`), draft fill (`color-mix(in srgb, var(--ow-color-tertiary) 10%, var(--ow-color-surface))`), badge reading **Draft** or **Suggested draft** (with source count). |
| Relation edge | Cubic Bézier path (`stroke-width: 1.5px`, `2.25px` when selected) + `6px` arrowhead + centered `11px` relation label | Default stroke `--ow-color-outline`; `org.` edges use `--ow-color-tertiary`; draft/suggested edges use `stroke-dasharray: 5 4`. |
| Selected state | Focus ring / `2.5px` primary stroke on node or edge | Displays the selection action bar below the viewport with **Edit in mappings** (for `org.` nodes/edges), **Create type draft** (for suggested recurring topics via `knowledge.ontology.propose`), or **Map as `org.` type/relation** (for `core`/module items). |

## Accessibility

- Every SVG node and edge carries `role="button"`, `tabIndex={0}`, descriptive `aria-label`, and `Enter`/`Space` keyboard activation.
- All colors preserve >= 4.5:1 text contrast on surface fills and do not rely on color alone: draft status uses both dashed outlines and explicit **Draft** / **Suggested draft** badges.

## Business terms and connections

The existing entity editor has a collapsed disclosure for aliases, states and watched states. Its checkbox reveals the connection ID and outside record type. The editor retains the existing preview, publish and restore actions. The form follows the surrounding Admin editor, with no direct Google counterpart for organization ontology mappings.

At a 1440 × 900 desktop viewport in Chrome, three 40 px high inputs share a row with 12 px gaps. The two connection inputs occupy the next row. Below 220 px per column the grid wraps. The disclosure and checkbox use native keyboard controls with associated labels. The English and Simplified Chinese message catalogs share the same keys.
