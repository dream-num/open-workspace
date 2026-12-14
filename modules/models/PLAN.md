# Models: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## A1.1: Contracts

Needs: W6.

1. `ModelService` and the use's declaration. Done in `platform/server-core/src/models.ts`, since modules do not import each other and there are no contracts packages yet; the module's own records are in `server/repository.ts`
2. `models` in the module manifest, checked at start like `configuration` and `events`: ids start with the module, kinds and needs are known. Done (`manifest.ts`)

## A1.2: Connections and models

Needs: A1.1.

1. Connections from presets, their keys sealed among the workspace's secrets (`SECRETS`), the test of a connection as an action of its own. Done
2. Model lists fetched where a connection publishes one, capabilities from the module's catalog, corrections by an administrator. OpenRouter discovery includes its dedicated speech and transcription models and uses its published capabilities for chat models. Done
3. Defaults by kind. Done

The connection editor supports isolated network routes, local macOS proxy detection and model-list timing. [Network tests](server/network.test.ts) cover scope, route retention, rejection of unknown profiles and WebSocket dispatch. The [Admin browser test](../../tests/models.spec.ts) covers selecting, resetting and testing the route.

## A1.3: Calls

Needs: A1.2, W14.

1. The resolution of a use, the call through the SDK, streaming, structured output checked against its schema. Done
2. The connection's queue: concurrency, rate limits, `Retry-After`, timeouts, interactive before batch. Done
3. Fallbacks, usage records, Admin › Apps › AI models. Done

Proves: AI-01 to AI-03, in `apps/api/src/models.test.ts` (HTTP and MCP) and `tests/models.spec.ts` (the page).

## A2: Policies and budgets

AGP-073 adds separate optional monthly amounts for a person's conversations and autonomous work. The shared reservation contract runs on SQLite and PostgreSQL and the Models policy scenarios exercise the public administration entry points.

Needs: A1, W4, W5, G9.

1. Models allowed by organization, a person's own choice where allowed. Done: `models.policy.allowedModels`, `models.policy.personalChoice`, `models.personal.get` and `.set` for uses declared `personal`
2. Where data may go: the region check before each call, private connections only where a policy says so. Done: `models.policy.privateData` against what a use `sends`, and `REGION_POLICY` for `process` and `send`, asked again where the call is made
3. Budgets and quotas, soft and hard; prompts kept for diagnosis for a limited time when turned on. Budgets and quotas done (`models.budget.*`); prompts for diagnosis not built (DESIGN.md, Open)

Proves: AI-04 to AI-06, in `apps/api/src/model-policies.test.ts` (HTTP and MCP, SQLite and PostgreSQL), `server/policy.test.ts` and `tests/models.spec.ts` (the Policies tab).

## A6: AI features an administrator turns on

First run and Admin use the same readiness rules for quick set-up (SET-013, AI-01, AI-04). Coverage includes role choices and worker availability in `apps/api/src/setup.test.ts`, organization policy and missing call voice in `apps/api/src/meet-live-translation.test.ts`, and explicit selection of live features in `tests/meet-live-translation.spec.ts`.

Needs: A1. [Decision 0054](../../docs/decisions/0054-ai-features-are-turned-on.md).

1. The manifest's `aiFeatures`, by addition in `platform/server-core/src/models.ts` and checked in `manifest.ts`; each module that declares uses declares its features, in a commit of its own. Done
2. The features' state and the move on both databases: migration 178, the repository's features, arrivals and organizations to move, and calls counted by use. Done
3. A call served only while its feature is on, with the model confirmed for its use; `models.feature.list`, `.enable`, `.disable`, `.acknowledge` and `models.setup.confirm`, the event `models.feature.changed`, the setting `models.features.withheld`, and the introduction at start. Done: `server/features.ts`
4. Admin › Apps › AI models › Features in place of Uses, the quick set-up and the notice of new features. Done: `client/Models.tsx`
5. Tests that relied on a default making a use work turn the feature on first. Done

| Id | Held by |
| --- | --- |
| AI-01 | `apps/api/src/ai-features.test.ts` on SQLite and PostgreSQL, the set-up confirmed over MCP and the feature called over HTTP and MCP; `tests/models.spec.ts` on the page |
| AI-03 | `apps/api/src/ai-features.test.ts` on both databases, turned off over MCP and on over HTTP and MCP, and withheld by the deployment; `server/features.test.ts`; `tests/models.spec.ts` |
| AI-10 | `apps/api/src/ai-features.test.ts` on both databases: a deployment taken back before migration 178 and started again, then a module installed, then a default changed; `server/features.test.ts` for the move's rules |

## A4: Private models

Needs: A1, N0.

1. The preset for a model server of the company's own (`self-hosted`): an address, an optional initial model list (`models` on `models.connection.create`, plus discovery from `/v1/models`), marked private by default. Done
2. `services/llm`: `node-llama-cpp` behind `/v1/chat/completions`, `/v1/embeddings`, `/v1/models` and `/v1/catalog`, its own `package.json`, lockfile and container image; `openworkspace add llm`; a commercial-use-only catalog (`Apache-2.0` / `MIT`) with `--catalog` and `--fetch` verifying byte size and SHA-256 and recording source, version and license in `catalog-provenance.json`. Done

| Id | Held by |
| --- | --- |
| AI-08 | `apps/api/src/private-models.test.ts` on SQLite and PostgreSQL over HTTP and MCP (against `services/llm/server.ts` via `tests/support/llm-stub.mjs` and a keyless self-hosted server), `services/llm/service.test.ts`, `modules/models/server/catalog.test.ts`, `tests/private-models.spec.ts` in Chrome; `apps/server/verify-install.mjs` qualifies the packaged offline installer with real GGUF weights |

## V1 server recognition

The voice session endpoints use authentication and check the transcription use, its selected engine, budget and organization policy. A person can open two concurrent sessions across their workspaces. Server recognition supports both OpenAI realtime events and compatible whole-file transcription. `models.voice.get` and `models.voice.set` expose the effective state and permitted preferences. The test-only `modelsfixture.voice` use exercises this public contract.

Usage records store fractional audio seconds. The terminal audit records the actor, use, engine, duration and outcome. Speech content stays out of the audit. The server checks in `apps/api/src/voice.test.ts` exercise normal and interrupted requests against a local provider. SQLite and PostgreSQL tests also cover persistence and migration of older rows. See the [voice design](../../docs/design/voice-input.md) and [V1 qualification](https://github.com/dream-num/open-workspace/issues/36).

## V4 the device as an engine

Needs: V1.

1. The organization's switches `models.voice.onDevice` and `models.voice.vendorService`, declared with the other voice settings and so drawn in Admin › Apps › Models, combined with the deployment's `models.voice.engines` in `voiceChoices`. Done
2. A device's report of its session bounded: the body, and the seconds by how long the session was open. Done

V1 already started, counted and audited a session given to the device. The checks in `apps/api/src/voice.test.ts` run on SQLite and PostgreSQL: VAT-11 (an encrypted conversation refused with the reason while the device is not allowed, then started on the device, with no ticket, no socket, no usage, and an audit record without audio or text), and VOI-007 (the vendor's service only where the deployment lists it and the organization turned its switch on, changed over HTTP and MCP, and never for an encrypted conversation). `tests/voice-device.spec.ts` is the browser's side.

## V5 tidying and reading aloud

Needs: V1, A1. The contracts come first, each in a commit of its own: the voice protocol in `platform/core/src/voice.ts` (a voice state's `tidy`, what tidying answers, what reads aloud, the excerpt a voice reads), `speak` on the models port in `platform/server-core/src/models.ts`, and the words said handed to a composer by the shared voice input.

1. Tidying: the use `models.voiceTidy` in the module's own manifest, the organization's list `models.voice.tidy`, `tidy` in a voice state, and the capability `models.voice.tidy` with the check that an answer adds nothing. Done: `server/tidy.ts`, `server/voice-settings.ts`, `server/voice.ts`
2. Reading aloud: the speech engine, `speak` in the calls with the organization's voice and limit, keeping speech in the company for reading too, and `models.speech.get`. Done: `server/engines/speak.ts`, `server/calls.ts`, `server/speech.ts`, `server/voice-settings.ts`

The package has scenarios of its own, from VOI-013 and VOI-022 of [requirements-voice-input.md](../../docs/requirements-voice-input.md). Copilot's are in [its plan](../copilot/PLAN.md#v5-tidied-transcripts-and-answers-read-aloud); the models module's are:

| Id | Scenario | Requirements | Held by |
| --- | --- | --- | --- |
| V5-01 | Tidying is off until an administrator names the voice use: a fast model alone tidies nothing, and the capability is not offered, over HTTP or MCP. Named, the voice state says so and the capability is offered. The use's own switch turns it off again, and an end-to-end encrypted conversation is never tidied | VOI-013, VOI-040, VOI-032 | `apps/api/src/voice-tidy.test.ts` on SQLite and PostgreSQL |
| V5-02 | The model is sent the words said and the instructions, nothing else, over HTTP and MCP; the proposal comes with the words as said; neither usage nor the audit log keeps a word | VOI-013, VOI-011, VOI-006 | `apps/api/src/voice-tidy.test.ts` on both databases; `server/tidy.test.ts` |
| V5-03 | An answer that adds, replaces or reorders words, that answers the transcript instead of tidying it, or that keeps too little of it, is not taken, and the words stay as said with the reason; a model out of reach is a refusal, not a guess | VOI-013 | `server/tidy.test.ts`; `apps/api/src/voice-tidy.test.ts` on both databases |
| V5-05 | What reads aloud for a person: a speech model where one is configured, else the device's own voice where the organization allows engines on the device, in the person's order of preference; a voice of the device maker's service only where the deployment lists it and the organization turned its switch on; no cloud model and no maker's service where speech stays in the company; otherwise nothing, with the reason. Over HTTP and MCP | VOI-022, VOI-007, VOI-040 | `apps/api/src/copilot-speech.test.ts` on both databases |
| V5-06 | A text is read through a use of the kind speech: what a voice reads at once goes to the model with the organization's voice, the audio comes back, a model that fails is followed by the use's next, and usage keeps the attempt and no word and counts nothing against the budget of seconds heard | VOI-022, VOI-006, VOI-008 | `server/calls.test.ts`; `apps/api/src/copilot-speech.test.ts` on both databases |

## BP19 image generation

Needs: A1, A6. For [BP19](../../docs/roadmap.md#business-plus-parity), whose illustrations in Slides and images in Docs (GEN-009) call it. The contract comes first, in a commit of its own: the kind `image` and `draw` on the models port in `platform/server-core/src/models.ts`.

1. The kind `image`, the capability `image` with the catalog's families, the engine for OpenAI's images API, `draw` in the calls with the shape and the limit of a description, usage with the operation `draw`, and the kind in Admin › Apps › AI models. Done: `server/engines/draw.ts`, `server/calls.ts`, `server/catalog.ts`, `client/Models.tsx`

| Id | Scenario | Requirements | Held by |
| --- | --- | --- | --- |
| GEN-AT-01 | An administrator chooses an image model for a use; a call answers one picture over HTTP and MCP and records it as usage; a connection that cannot draw is refused with the reason, and a model that fails gives way to the use's next | GEN-010 | `apps/api/src/model-images.test.ts` on SQLite and PostgreSQL, `server/calls.test.ts`, `server/engines/draw.test.ts`, `server/catalog.test.ts` |
| GEN-AT-11 | With an allowance of one, the second request of the month is refused with the allowance's name, its number and the day it starts again, in the page and over HTTP and MCP | GEN-013, GEN-014 | `apps/api/src/bp19-allowances.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `server/allowances.test.ts`, `server/testing.ts` on memory/SQLite/PostgreSQL, `tests/bp19-allowances.spec.ts` |

## AP7: Work without a model, and the inside agents' costs metered apart

Needs: A2, A6, AP2, AP4. [Requirements on agent permissions](../../docs/requirements-agent-permissions.md), AGP-072 and AGP-073.

1. The manifest's `meter` on an inside agent's AI feature, by addition in `platform/server-core/src/models.ts` and checked in `manifest.ts`; `ModelMeter` for a record's line; `operation.meter` on the audit record. Done
2. Copilot names its features' lines: its panel, voice input and answers read aloud `conversation`, the agent's work on its own `onItsOwn`. Done
3. Each attempt keeps its line and the outside app it came through (migration 266 on both databases); `models.usage.list` answers and filters by line; `models.policy.get` answers the month by line; a refused call's audit record names its line. Done
4. Admin › AI models: the line and the app in Usage with a filter, the month by line in Policies. Done
5. An outside agent's whole path on a deployment with no model. Done: AGP-AT-01

| Id | Scenario | Requirements | Held by |
| --- | --- | --- | --- |
| AGP-AT-01 | A deployment of one person, no model: an outside agent makes a sheet, writes 12, 34 and a sum and reads back 46; follows a task it queued; an act that leaves the workspace asks her first and runs once approved; her activity names the agent; Copilot says once, with the reason, that it needs a model and is not offered as a tool; no model call, no usage, nothing spent on any line | AGP-072 | `apps/api/src/no-model.test.ts` over HTTP and MCP on SQLite and PostgreSQL; `tests/no-model.spec.ts` (written, run on the Mac runner where it says so in the pull request) |
| AP7-02 | Each call keeps whose cost it is and the app it came through; usage lists and filters by line over HTTP and MCP; the month's budget by line adds up to the spend; a call refused at a person's quota names its line in the audit and asks no model | AGP-073 | `apps/api/src/model-meters.test.ts` on SQLite and PostgreSQL; `server/calls.test.ts` (the organization's agent); the repository's contract on memory, SQLite and PostgreSQL |
| AP7-03 | An outside agent mentioned in Chat answers over A2A where no model is configured, and no model call is recorded | AGP-072, AGP-087 | `apps/api/src/mention-task.testing.ts` through `agent-connectors.test.ts` on both databases |

R6 uses the existing background speech connection queue for authorized Ogg/Opus tracks. The [recording adapter test](server/calls.test.ts) verifies the original bytes, timestamped provider response and measured usage. Interactive voice capture keeps its PCM/WAV duration checks.

MA2 adds a call's live utterance: `transcribe` takes a `LiveAudio`, Opus in Ogg pages as the call carried it, and sends it to the same file engine at interactive priority and outside any task ([the agent as host](../../docs/design/agent-host.md), section 3). It is refused unless it is one whole stream whose packets last as long as its caller says ([`ogg-opus.ts`](../../platform/core/src/ogg-opus.ts) reads the pages without decoding), and its `authorize` runs immediately before it is sent. The [live utterance test](server/calls.test.ts) verifies the bytes the engine got, the metered seconds, and that nothing is sent once the call stopped being heard.

For OpenRouter, the live utterance asks for plain JSON. Recordings still request timed segments. The call tests check both requests and their distinct responses against the same provider stub.

The [OpenRouter call tests](server/calls.test.ts) cover preview opt-in, HTTP 403 before audio, an interrupted session after audio, one final commit, and provider sorting restricted to hosting. The [Meet test](../../apps/api/src/meet-agent-speech.test.ts) uses the Admin path on SQLite and PostgreSQL. The [isolated voice probe](server/engines/realtime-probe.testing.ts) times a synthetic speech-to-speech request separately from session setup. It paces synthetic PCM in 20 ms frames and tests cancellation both before microphone commit and during a response. It cannot publish speech. Live provider acceptance requires a preview-enabled workspace and a check of the transcript and first voiced frame.

For direct Google connections the [call tests](server/calls.test.ts) cover setup refusal, timeout, correction of an interim address, and a dropped session without replay. The [composed Meet tests](../../apps/api/src/meet-agent-speech.test.ts) assign live transcription and speech separately, then verify a spoken turn on SQLite and PostgreSQL with a local provider fixture (AGH-112, AGH-120, AGH-121, AGH-300). The [speech engine tests](server/engines/speak.test.ts) also check first audio before completion, truncation and invalid events.

MA3 streams OpenRouter call speech as mono PCM. Voices declaring a different sample rate, including 44.1 kHz, are converted to 24 kHz as the bytes arrive. The [speech engine tests](server/engines/speak.test.ts) cover format negotiation, duration and stereo rejection (AGH-120, AGH-300).

- [x] [CA9](../../docs/decisions/0115-space-owned-agents.md) A service model slot carries the originating appointment id for the queue to verify at execution.
