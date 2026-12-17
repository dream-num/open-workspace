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

## Errors shared with programs

The published contract in `src/errors.ts` requires `code` and `message`. A module may pass guidance as the third argument of `WorkspaceError`. Its `detail` is a JSON object with facts that the caller may see, such as the name of an invalid field and its allowed values. Readers also accept an existing producer's text detail, as used by automation flow runs. A `hint` tells the caller what to do next. A producer that knows whether the same request can be retried sets `retryable`. When it knows how long to wait, `retryAfter` gives whole seconds, including zero. An absent flag gives no retry advice.

Adapters can call `error.toBody()` and validate or describe its JSON with `errorBodySchema`. Existing two-argument errors produce their original two fields. Callers can accept additional fields as the contract grows. A producer knows whether a write can be safely retried and can tell the caller to reuse its idempotency key in the hint ([decision 0035](../../docs/decisions/0035-ways-in-for-agents.md)).

## How it works

- The schema is the source and the TypeScript type follows from it, so what is validated and what is typed cannot drift.
- `CapabilityDefinition` and `EventEnvelope` are as in the architecture, sections 7 and 16.
- The contract kit takes an implementation of an interface and runs the shared cases against it. A module's provider, a connector and both databases are tested this way.

## Settled

- Where the file model lives: here. `WorkspaceFile`, the containers, the kinds and the catalog rules are the platform's, because every app that makes files uses them and both cores need them; what only Drive uses moves to `modules/drive/contracts` when that package is made ([decision 0011](../../docs/decisions/0011-file-model-is-the-platforms.md))

## Chat platform installations (AP8.2)

Public installation views expose credential presence, derived readiness, first verified contact, revocation details and the configuration an administrator can copy on every read. The mention hand-over identifies its installation, platform speaker, conversation and delivery id. Its text stays in identity's delivery store.

The installation capabilities and events use the lowercase `identity.platform` namespace. [AP8 decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7184875420).

`PlatformLink` binds one organization's outside speaker to the account that confirmed the link. The personal and administrator list contracts expose the link and its timestamps. The mention event has an optional `account` field for the resolved account. Identity registers these capabilities for HTTP and MCP and publishes the link events when confirmation or revocation commits.

## Live role (RT1)

An authenticated client may send an application ping with a non-negative safe integer sequence. The peer echoes it in a pong. A pong proves the application path is responsive at that instant. It has no event id, never advances a replay cursor and does not acknowledge delivery. The WebSocket control heartbeat runs independently. Clients that do not send a ping receive no new message.

The optional `focus` client frame of `open-workspace.live.v1` names one event type, one subject and the last position loaded by the timeline, or clears the hint with a null view. This frame neither subscribes to events nor marks anything read. An event frame may carry a private `view` next to its unchanged event envelope. Older servers can reject the separate hint without affecting existing subscriptions. An absent or unusable view always leaves the original authorized read path available.

The cluster role `live` identifies a trusted server process accepting the existing live protocol. Its session and authorization checks require the shared stores. The optional Matrix service retains the role `chat`.

## Open

- How schemas are written so that types follow. W2 wrote the schemas of capability inputs and outputs by hand, next to TypeScript types written by hand, and the tests check every output against its schema (`WORKSPACE_TESTING`). Deriving types from schemas, by a library such as TypeBox or by generation, is still to be tried
- How a contract's version is stated and checked between packages. The host refuses a module built for another `PLATFORM_API` (W3); versions between two modules' contracts are not checked
