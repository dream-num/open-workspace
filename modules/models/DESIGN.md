# Models: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The whole design, with the Admin pages, private models and translation, is [docs/design/models.md](../../docs/design/models.md). A1 and voice input (V1, V4) are built; policies and budgets (A2), private models (A4) and translation (A3) are not.

## Shape

- `server/`: `index.ts` (the module: it provides `MODELS`, reads every loaded module's uses from the manifests the host hands it, defines each connection's queue), `calls.ts` (`ModelService`: resolution, the queue, fallbacks, usage), `providers/` (the Vercel AI SDK, imported nowhere else), `presets.ts`, `catalog.ts` (what a model of a known family can do), `admin.ts` (the capabilities and events), `repository.ts` with `memory.ts` and the contract `testing.ts`, and `fixture.ts`, a module the server has only under `WORKSPACE_TESTING`.
- `client/`: Admin › Apps › AI models, one page with a tab per part.
- The port and the manifest's declaration are in `platform/server-core/src/models.ts`; the tables in `platform/database/src/schema/models.ts`.

## Contracts

```ts
// platform/server-core/src/models.ts
interface ModelUseDeclaration {
  id: string;                         // "minutes.summary": starts with the module that declares it
  kind: "chat" | "fast" | "vision" | "embedding" | "speech" | "transcription";
  needs?: ("tools" | "structured-output" | "images-in")[];
  label: string; description: string;
  priority?: "interactive" | "batch";
}
interface ModelService {
  generate(input: GenerateInput, context: ExecutionContext): Promise<GenerateResult>;   // tools, `output` (a JSON Schema), `onText` for streaming
  embed(input: EmbedInput, context: ExecutionContext): Promise<Embeddings>;
  transcribe(…), streamTranscribe(…), translate(…);   // `unsupported` until V1 and A3
  available(use: string, context: ExecutionContext): Promise<Availability>;
}
```

A module declares `models: [...]` in its manifest, requires `MODELS`, calls `generate` or `embed` with the caller's context, and answers `available(use, context)` as the `availability` of each capability built on a use, so that a use turned off or without a model is not offered (AI-03). It never sees a provider, a key or a type of the SDK.

## Data

In the workspace database, both forms (migration 14): `models_connections` (preset, address, the reference of the sealed key, region, private, limits, on, the last test's health, version), `models_models` (per connection: name, capabilities, whether an administrator corrected them, context length, price, on), `models_defaults` (a model per kind), the deployment's; `models_uses` (per organization and use: on, model, fallbacks, version) and `models_usage` (per attempt: organization, actor, module, use, connection, model, operation, tokens, estimated cost in millionths of a dollar, duration, outcome, detail, request, attempt). Prompts and answers are kept nowhere.

## How it works

- **Resolution.** A use takes the organization's model for it, or the deployment's default for its kind, then its fallbacks, keeping those whose connection and model are on and that can do what the use declares and the call needs (tools offered, a schema, an image). The person's own choice comes with A2.
- **The queue.** Each connection has a W14 queue, `models.<connection>`, with its concurrency, calls a minute and timeout, a breaker, and interactive calls before batch ones. An attempt is a task of it whose input names the call and nothing the call asks: the prompt stays in the memory of the server that waits for the answer, and when the worker gives the task its turn, the call is made there. A task whose call this server does not hold (after a restart, or taken by another server) fails at once, since nobody waits for it. A change of a connection's limits holds from the queue's next pass.
- **Fallbacks and `Retry-After`.** A failure, a timeout, or a wait in the queue past what the use may wait (30 s interactive, 10 min batch) moves on to the next model. A 429 leaves that model alone for as long as `Retry-After` says (5 s when it says nothing): a call that may wait that long waits, with its task's `runAfter`, and asks again, twice at most; one that may not goes on at once, and so do the calls after it until the time is over. Streamed text that has reached the caller cannot fall back.
- **Usage.** Every attempt is recorded, also one not made because its model was left alone or its turn did not come, with its outcome: `done`, `failed`, `rate_limited`, `timeout`, `waited`, `cancelled`.
- **Keys.** A key is sealed with the workspace's secrets (`SECRETS`, decision 0012) and only its reference kept; a new key gets a reference of its own, and the old one is emptied once the change is kept. Answers say only whether a key is set. A kept key is sent only to the address it was given for: a connection moved to another address needs its key again, or loses it, so an administrator who does not know a key cannot have it sent to a server of their own. The secrets' store cannot join a module's transaction on SQLite, so a key is sealed before the change and forgotten again if the change is refused.
- **Voice on the device** (V4; [design/voice-input.md, section 5](../../docs/design/voice-input.md#5-engines-on-the-device)). The engines a person may be given are what the deployment lists in `models.voice.engines`, an organization kept of it, and the organization's two switches allow: `models.voice.onDevice` (on; a limit) and `models.voice.vendorService` (off; not a limit, since a limit that is off could never be turned on below the deployment). `voiceChoices` in `server/voice-settings.ts` is the one place that combines them. The session's start chooses among them by what the client says it has (`recognizers`); an encrypted conversation gets the device or the refusal `device_only`, and the vendor's service is given neither to it nor where speech is kept in the company. A session on the device has no ticket, counts as one of the person's two, and is closed by `POST …/voice/sessions/<session>/end`: a body of at most 1 KiB with an outcome, the seconds and an error code, of which the audit keeps no more seconds than the session was open and no error but a standard code. One never reported is closed 60 seconds after its longest duration. It calls no model, so it is no usage.
- **Who.** Connections, models and defaults are the deployment's, changed by its administrators (scope `admin`); an organization's administrators see them and change its uses, and read its usage. Every capability is administrative, so it reaches MCP only where the organization opened administration, and an app needs its grant's `administer` to act as an administrator.

## Open

- Voice input: an organization's switches for the device are for all its uses. The voice design says the device is allowed per use and listed on the Uses page with the server's models; that is not built.
- Voice input: `models.voice.engines` can still be shortened by an organization, which now says the same as turning `models.voice.onDevice` off. Whether the list becomes the deployment's alone is the owner's choice.
- Voice input: a device's report of its session is taken as given, within the limits; the server cannot know what a device heard.
- How a deployment file declares connections, for deployments configured without Admin.
- Several servers: a call's task must be run by the server that asked for it. Today one process runs the API and the worker (section 26 of the architecture); with the worker apart (`WORKSPACE_WORKER=off`) the module answers `unavailable` rather than queue calls nobody would make. The packages of several machines (N) need either a queue per server or a lease the asking server takes.
- The presets of the other providers the design names (Azure, Bedrock, Doubao, Zhipu, Kimi, MiniMax), and a model added by hand for a server that publishes no list.
