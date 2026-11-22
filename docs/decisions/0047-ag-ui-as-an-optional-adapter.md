# 0047 Copilot shows a run in its own events; AG-UI is an adapter beside them, and apps describe their surface in the core

Date: 2026-11-22. Status: accepted with C1, for the owner to confirm on its pull request.

## Context

The Copilot design left two things to C1 ([design/copilot.md](../design/copilot.md), sections 3 and 7; [architecture.md](../architecture.md), the table of open questions): whether AG-UI is used, and so in which events the panel follows a run; and where the context protocol lives, since an application contributes context "without depending on Copilot" (SUP-03) while the protocol is "Copilot's own contract" (COP-02). The client shell also had no place for a panel beside the page.

The alternatives weighed:

| Question | Alternatives |
| --- | --- |
| The panel's events | AG-UI's own events and its client SDK in the panel; Copilot's own run events with AG-UI as a mapping at the edge; no AG-UI at all |
| The context protocol | In Copilot's contracts, which an app's client may not import (a module never depends on another, `scripts/boundaries.mjs`); in the client core alone, which the server cannot read; in the core, which both sides and every app may use |
| A panel beside every page | Copilot drawing its own button in each app's header, which edits every app; a contribution point of the client core that any app with a panel uses, as the Flows app will |

## Decision

1. **Copilot's own run events are the interaction contract** (`RunEvent` in `modules/copilot/contracts`): the panel follows them as server-sent events, programs read them through `copilot.run.read`. They say what the experience of section 7 needs, the questions before a call that leaves the workspace or cannot be undone included, without AG-UI's interrupt round trip.
2. **AG-UI is adopted as an optional adapter**: `protocols/ag-ui`, a module of its own that reaches Copilot only through its runs port, maps the events to AG-UI 1.0 and an AG-UI input to a run, a thread to a conversation, a question to an interrupt and a resume entry to its answer. It pins `@ag-ui/core` 1.0.5, is tested against its schemas, and is the only importer of it. It shortens the way for AG-UI clients (CopilotKit and the others) and costs Copilot nothing when it is left out or turned off (COP-11, SAT-05).
3. **The context protocol is in the core** (`platform/core/src/surface.ts`): the envelope, content references and the schema, which says nothing of Copilot and which Sites or any other reader can take. The page describes its surface through the client core (`surface.ts`): the frame for every page, an editor's session for what is selected in it. Copilot's own types, the resolved context among them, stay in its contracts.
4. **A side panel is a contribution of an app's manifest** (`AppManifest.panel`): the client core draws its button before the apps launcher in every header and in the editor's, and the open panel on the right of the page.

## Consequences

- The panel needs no AG-UI client, and an AG-UI client needs nothing of the panel.
- An app that wants Copilot to see inside it implements `EditorSession.surface` or provides a surface of its own; the sheets editor is the first.
- The Flows app's panel (F1) uses the same contribution point.
- The architecture's open question on the first agent runtime and AG-UI is settled: pi-agent-core ([decision 0041](0041-agent-runtime-pi.md)) and this decision.
