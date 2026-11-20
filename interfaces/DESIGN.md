# Interface packs: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The reasons and the four layers are in [A replaceable interface](../docs/design/interface.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`interfaces/<pack>/`, one package each: `tokens/` (the token set, in the Design Tokens format), `skin/` (stylesheets over the components' class names), `arrange/` (arrangements per kind of file, and the navigation), `frames/` (shell, editor, home), `index.ts` (the `InterfacePack`). `interfaces/tools/` builds custom properties and engine themes from a token set and checks contrast.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts. `InterfacePack` itself is defined in `platform/client-core`, which is what a pack is built against.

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
- An arrangement is data. The platform checks it against the command catalog when the page starts and leaves out, with a warning, what names a command that is not there.
- A frame is a component with named places. It is given the places filled and never the engine.

## Interface

The pack `google` follows Google Workspace, as recorded in [docs/ui/](../docs/ui/README.md). Each further pack names its own reference and keeps its measures in its own folder.

## Open

- Whether the token file is written by hand or exported from a design tool
- Which properties of Univer's own panels the theme does not reach; listed in U1
- The second pack's reference
