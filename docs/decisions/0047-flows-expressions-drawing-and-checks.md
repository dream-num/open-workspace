# 0047 Flows read jq with the module's own interpreter, draw their flowchart themselves, and are checked by a dry run of the pipeline

Date: 2026-11-22. Status: accepted for F1 and F2, taking the proposals the design made; each can be replaced without changing a flow's definition.

## Context

Decision 0034 and decision 0036 left three things to settle when F1 started ([design/automation.md](../design/automation.md), "Open"): the library that evaluates the DSL's runtime expressions, which are jq by default; the drawing of the flowchart, React Flow (MIT) or the workspace's own; and how "the owner may do each step now" and "the input still fits" are checked before a flow is turned on (FLW-020). F1 also needed a button beside Copilot's in every app's header (FLW-001), which no header could take from a module.

The alternatives:

- Expressions: a jq built for the browser and Node (jq compiled to WebAssembly, about 1 MB, or `node-jq`, which runs the jq binary and so cannot run in the page); a JavaScript expression language; or an interpreter of the jq subset a flow needs.
- Drawing: React Flow, which gives panning and zooming of nodes placed at coordinates and leaves the layout to the caller; or nested lists drawn with CSS, whose layout is the definition's tree itself.
- Checking a step: call it (it would act), give every capability a sibling "check" capability, or take the call through the pipeline up to its implementation, with a hook a capability may add to look at what its input points at.
- The header button: edit each header for Flows, or let an app's manifest name a panel that every header draws.

## Decision

1. **Expressions are jq, read by the module's own interpreter** (`modules/automation/contracts/expression.ts`): paths into variables, comparison, logic, arithmetic, the alternative `//`, text interpolation, building lists and objects, `if`, iteration with `[.[] | …]`, and a fixed list of functions. It is pure TypeScript shared by the page, which reads an input as text and chips, and the server, which evaluates it; nothing reaches `eval` (decision 0002). A pattern given to `test` is bounded. What it does not have is refused by name when a flow is checked. A full jq can replace it behind the same `parse` and `evaluate` if flows need more.
2. **The flowchart is the module's own**: the definition's tree drawn as nested ordered lists with CSS, a Check if's paths side by side, a loop in a frame. The layout needs no coordinates and is the same for everyone; a screen reader reads it as a list (FLW-051); zooming and fitting are a CSS scale. React Flow is not added.
3. **A step is checked by a dry run of the pipeline**: `CapabilityRegistry.check` runs the channel, the scopes, availability, the input's schema, the authorization of the resources the input points at, and the capability's optional `check`, which answers findings about what the input points at (a sheet's column, say), and records nothing. Values known only at run time are stood in for by samples of their schema. A test run's preview is `ExecutionContext.preview`, which the pipeline gives only to a capability that declares `preview: true`.
4. **An app may offer a panel beside every page** (`AppManifest.panel`): the product bar, the home pages, the editor shell and Drive draw a button for each app the organization has on, by the apps launcher, and open its panel on the right. Flows is the first; Copilot's panel can use the same point.

## Consequences

- No dependency is added; `docs/licenses.md` does not change.
- A module that wants its steps checked deeper than their schema adds `check` to its capabilities, and declares `preview: true` when it can say what it would do without doing it; the test fixture of the automation module shows both.
- The flowchart does not pan freely; a very large flow is fitted to the screen and its Check if paths folded.
- `platform/server-core` and `platform/client-core` gained one contract each (`check`, `panel`), added in commits of their own.
