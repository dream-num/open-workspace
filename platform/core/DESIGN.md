# Core contracts: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

One package, `@open-workspace/core`, with no dependency. `src/ids.ts`, `resource.ts`, `context.ts`, `capability.ts`, `event.ts`, `config.ts`, `errors.ts`, `results.ts`; `schema/` holds the JSON Schemas; `testing/` holds the contract test kit.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
type Id<K extends string> = string & { readonly kind: K };

interface ResourceRef {
  workspaceId: Id<"workspace">;
  type: string;                       // "drive.file", "sites.project": registered by the owning module
  id: Id<"resource">;
  source?: { connectionId: string; sourceId: string };   // only for a mounted source
}

interface ExecutionContext {
  workspaceId: Id<"workspace">;
  actor: { kind: "user" | "service" | "application"; id: string };
  onBehalfOf?: Id<"user">;            // set when an application or an agent acts for a person
  application?: string;               // "web", "copilot", an MCP client's id
  delegation?: { scopes: string[]; resources?: ResourceRef[]; actions?: string[] };
  requestId: string;
  taskId?: string;
}

type ErrorCode = "invalid_input" | "unauthenticated" | "forbidden" | "not_found" | "conflict"
  | "precondition_failed" | "unsupported" | "not_enabled" | "not_configured" | "unavailable"
  | "rate_limited" | "internal";

interface Page<T> { items: T[]; next?: string }
interface TaskHandle { taskId: string; state: "queued" | "running" | "waiting" | "failed" | "done" | "cancelled" }
```

## How it works

- The schema is the source and the TypeScript type follows from it, so what is validated and what is typed cannot drift.
- `CapabilityDefinition` and `EventEnvelope` are as in the architecture, sections 7 and 16.
- The contract kit takes an implementation of an interface and runs the shared cases against it. A module's provider, a connector and both databases are tested this way.

## Open

- How schemas are written so that types follow. W2 wrote the schemas of capability inputs and outputs by hand, next to TypeScript types written by hand, and the tests check every output against its schema (`WORKSPACE_TESTING`). Deriving types from schemas, by a library such as TypeBox or by generation, is still to be tried
- How a contract's version is stated and checked between packages. The host refuses a module built for another `PLATFORM_API` (W3); versions between two modules' contracts are not checked
- Where the file model lives. The architecture puts a domain's models into its contracts package (section 5), and W1's plan moved `files.ts` to `modules/drive/contracts`. But the client core keeps files in the browser and the server core hands files to other modules through `Documents`, and the dependency rules let both depend on the core only. Proposal: the file model (`WorkspaceFile`, the containers, the catalog rules) is the platform's, because every app that makes files uses it, and stays in the core; what only Drive uses moves to `modules/drive/contracts` when that package is made: its routes for uploads, conversion and the catalog import. The alternative lets both cores depend on Drive's contracts, which makes Drive a part of the platform. Settled by the owner before W4
