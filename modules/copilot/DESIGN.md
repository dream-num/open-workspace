# Copilot: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/copilot.md`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface ContextEnvelope { schemaVersion: 1; contextId: string; workspaceId: string; moduleId: string; surfaceId: string;
  resources: ResourceRef[]; selection?: unknown; viewState?: unknown; revision?: string; capturedAt: number; contentRefs?: ContentRef[]; providerId: string }

interface ContextProvider { id: string; capture(): Promise<Omit<ContextEnvelope, "schemaVersion" | "contextId" | "capturedAt">> }

interface AgentProvider {
  supports: { streaming: boolean; tools: boolean; state: boolean; cancel: boolean; resume: boolean };
  run(task: AgentTask, tools: ToolSet, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<void>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `copilot_sessions`, `copilot_runs` (state, target resource, revision read, profile version)
- `copilot_artifacts` (run, resource ref)
- Profiles are configuration values

## How it works

- The page sends an envelope; the server checks every reference in it and builds the tool set from the registry for this person.
- A task keeps its target and the revision it read. Before it writes, both are checked again.
- A tool call goes through the pipeline as the person, with Copilot named as the application.

## Interface

Follows the Gemini side panel of Google Workspace: the button in the header, the panel on the right, suggestions, the conversation with its steps shown. To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The first agent runtime; whether AG-UI is used
