# Models: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## A1.1: Contracts

Needs: W6.

1. `ModelService` and the use's declaration. Done in `platform/server-core/src/models.ts`, since modules do not import each other and there are no contracts packages yet; the module's own records are in `server/repository.ts`
2. `models` in the module manifest, checked at start like `configuration` and `events`: ids start with the module, kinds and needs are known. Done (`manifest.ts`)

## A1.2: Connections and models

Needs: A1.1.

1. Connections from presets, their keys sealed among the workspace's secrets (`SECRETS`), the test of a connection as an action of its own. Done
2. Model lists fetched where a connection publishes one, capabilities from the module's catalog, corrections by an administrator. Done
3. Defaults by kind. Done

## A1.3: Calls

Needs: A1.2, W14.

1. The resolution of a use, the call through the SDK, streaming, structured output checked against its schema. Done
2. The connection's queue: concurrency, rate limits, `Retry-After`, timeouts, interactive before batch. Done
3. Fallbacks, usage records, Admin › Apps › AI models. Done

Proves: AI-01 to AI-03, in `apps/api/src/models.test.ts` (HTTP and MCP) and `tests/models.spec.ts` (the page).

## A2: Policies and budgets

Needs: A1, W4, W5, G9.

1. Models allowed by organization, a person's own choice where allowed. Done: `models.policy.allowedModels`, `models.policy.personalChoice`, `models.personal.get` and `.set` for uses declared `personal`
2. Where data may go: the region check before each call, private connections only where a policy says so. Done: `models.policy.privateData` against what a use `sends`, and `REGION_POLICY` for `process` and `send`, asked again where the call is made
3. Budgets and quotas, soft and hard; prompts kept for diagnosis for a limited time when turned on. Budgets and quotas done (`models.budget.*`); prompts for diagnosis not built (DESIGN.md, Open)

Proves: AI-04 to AI-06, in `apps/api/src/model-policies.test.ts` (HTTP and MCP, SQLite and PostgreSQL), `server/policy.test.ts` and `tests/models.spec.ts` (the Policies tab).

## A4: Private models

Needs: A1, N0.

1. The preset for a model server of the company's own: an address, a model list, marked private
2. `services/llm`: node-llama-cpp behind `/v1/chat/completions`, `/v1/embeddings` and `/v1/models`, its own package.json, lockfile and image; `open-workspace add llm`; a catalog of models whose license allows commercial use, fetched with their source, version and license recorded

Proves: AI-08.

## V1 server recognition

The voice session endpoints use authentication and check the transcription use, its selected engine, budget and organization policy. A person can open two concurrent sessions across their workspaces. Server recognition supports both OpenAI realtime events and compatible whole-file transcription. `models.voice.get` and `models.voice.set` expose the effective state and permitted preferences. The test-only `modelsfixture.voice` use exercises this public contract.

Usage records store fractional audio seconds. The terminal audit records the actor, use, engine, duration and outcome. Speech content stays out of the audit. The server checks in `apps/api/src/voice.test.ts` exercise normal and interrupted requests against a local provider. SQLite and PostgreSQL tests also cover persistence and migration of older rows. See the [voice design](../../docs/design/voice-input.md) and [V1 qualification](https://github.com/dream-num/open-workspace/issues/36).

## V4 the device as an engine

Needs: V1.

1. The organization's switches `models.voice.onDevice` and `models.voice.vendorService`, declared with the other voice settings and so drawn in Admin › Apps › Models, combined with the deployment's `models.voice.engines` in `voiceChoices`. Done
2. A device's report of its session bounded: the body, and the seconds by how long the session was open. Done

V1 already started, counted and audited a session given to the device. The checks in `apps/api/src/voice.test.ts` run on SQLite and PostgreSQL: VAT-11 (an encrypted conversation refused with the reason while the device is not allowed, then started on the device, with no ticket, no socket, no usage, and an audit record without audio or text), and VOI-007 (the vendor's service only where the deployment lists it and the organization turned its switch on, changed over HTTP and MCP, and never for an encrypted conversation). `tests/voice-device.spec.ts` is the browser's side.
