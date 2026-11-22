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

### Profiles (COP-06, COP-07)

`@open-workspace/copilot-contracts` supplies the versioned `AgentProfile` record and its JSON Schema. The record carries the workspace, scope, owner and configuration version with the Markdown body. A profile update supplies the scope, Markdown and expected configuration version. The future handler derives the workspace and owner from the authenticated caller and checks permissions before changing the setting.

`agentProfileSetting` declares the Markdown value for the organization and the person. The configuration service supplies versions, the effective source and locks. `agentProfilePlace` addresses a personal value by both the authenticated workspace and member, so each workspace has its own profile and version. The next run reads the current profile. Permissions and policy remain configuration and authorization concerns outside the Markdown.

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

- Whether AG-UI is used. [Decision 0041](../../docs/decisions/0041-agent-runtime-pi.md) selects the first runtime.
