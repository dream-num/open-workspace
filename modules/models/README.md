# Models

The only place in the workspace that calls a model: connections to providers, relays and the company's own model servers; the models they offer; the uses other modules declare; the policies, budgets and usage of each organization; and the administrator's pages for all of it.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | A1, A2, A4, in the [roadmap](../../docs/roadmap.md#models); A3 makes the `translation` module beside it; V1, V4 and V5 add voice input, tidying and reading aloud ([roadmap](../../docs/roadmap.md#voice-input)) |
| Requirements | AG-05, COP-07, COP-08, CFG-04, CFG-05, ADM-02, ADM-05, NFR-02, GLB-054 to GLB-057; RTC-043 and RTC-046 through it |
| Read first | [Models](../../docs/design/models.md), [decision 0018](../../docs/decisions/0018-models.md), [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md); for voice input [its design](../../docs/design/voice-input.md) and [decision 0025](../../docs/decisions/0025-voice-input.md) |
| Depends on | `platform/*`, `modules/admin`; `modules/organization`, `modules/authorization` and `modules/region` for A2 |
| Today | A1 and A2 are built. `server/` provides `ModelService` (`MODELS`, platform/server-core/src/models.ts): a use a module declares in its manifest is resolved for the caller's organization to its model, or its kind's default, and its fallbacks, called through the Vercel AI SDK in `server/providers/` and the speech adapters in `server/engines/` as a task of its connection's W14 queue, with `Retry-After` honored and every attempt recorded as usage. Connections come from seven presets, with keys sealed among the workspace's secrets; a test fetches their models, whose capabilities come from the module's catalog (`server/catalog.ts`) and an administrator's corrections. `client/` is Admin › Apps › AI models: Connections, Models, Uses (with the defaults by kind), Policies, Usage. A2 checks every model a call would try against the organization's policy (`server/policy.ts`): the models it allows (`models.policy.allowedModels`), the kinds of data a use `sends` that it keeps on connections marked private (`models.policy.privateData`, through `platform/server-core/src/data-policy.ts`), and the region module's residency check (`REGION_POLICY`) for processing in the connection's region and sending to an outside host, asked again where the call is made after its wait. Its monthly budget and per-person quota (`models.budget.*`), held against the estimated cost of the usage records, refuse batch work before it is queued and warn or refuse interactive work as configured; refusals are audited as `models.call`, and answers carry `notices`. A person chooses their own model for uses declared `personal` with `models.personal.get` and `.set`; one the organization no longer allows falls back to its model and says so. `models.policy.get` gives administrators the policy and the month's spend; policy changes raise `models.policy.changed`. Administrators manage model deployment through `models.*` capabilities. A composer reads and updates its permitted voice preferences with `models.voice.get` and `models.voice.set` and sends audio over authenticated HTTP or WebSocket sessions. Connection and use changes raise `models.connection.changed` and `models.use.changed`. `server/fixture.ts` is a module the server has only under `WORKSPACE_TESTING`, which declares text, embedding and transcription uses for tests. V1 resolves speech uses through the same connection queue. `streamTranscribe` and `transcribe` accept audio bytes for server recognition. Sessions enforce policy and budget, report fractional audio seconds and audit the terminal outcome. V4 makes the device an engine: an organization's switches `models.voice.onDevice` and `models.voice.vendorService`, beside the other voice settings in Admin › Apps › Models, say whether a recognizer on the person's device and the device maker's service may listen, within what the deployment lists in `models.voice.engines`; a session given to the device is started, limited and audited here, and brings neither audio nor text. V5 adds two things. Tidying: where an organization names a voice use in `models.voice.tidy`, which is empty unless set, the fast text model of the module's own use `models.voiceTidy` removes filler words and false starts from what was said and fixes its punctuation; it is sent the words said and nothing else, and `models.voice.tidy` answers its proposal with the words as said beside it, taken only when it adds no word. Reading aloud: `ModelService.speak` reads a text through a use of the kind speech, by OpenAI's speech API (`server/engines/speak.ts`), with the organization's voice and limit (`models.speech.voice`, `models.speech.maxCharacters`), recorded as usage; `models.speech.get` says what would read for a person, a speech model or the device's own voice, by the same switches as for listening. Translation belongs to A3. |

## Owns

- `ModelConnection`, `ModelInfo`, `ModelUse`, `ModelPolicy`, `ModelUsage`
- The providers inside: the Vercel AI SDK's, and adapters for machine translation services
- Admin › Apps › AI models

## Offers to others

- `ModelService`: `generate`, `embed`, `transcribe`, `streamTranscribe`, `speak`, `translate`, `available`
- The voice endpoint: `POST /workspace-api/models/voice/sessions`, the WebSocket `/workspace-api/models/voice` and `POST /workspace-api/models/voice/transcriptions`, on the protocol in `platform/core`
- The manifest's `models`, the uses a module declares, checked at start like settings and events
- Capabilities, administrative, so offered over MCP only where an organization opened administration: `models.preset.list`, `models.connection.list`, `.create`, `.update`, `.remove`, `.test`, `models.model.list`, `.update`, `models.default.set`, `models.use.list`, `.update`, `models.usage.list`, `models.policy.get`
- For every person, not administrative: `models.voice.get`, `models.voice.set`, `models.voice.tidy` (offered where an organization tidies a voice use and a model serves it), `models.speech.get`, `models.personal.get`, `.set`
- The use `models.voiceTidy`, the module's own, for the fast text model that tidies what was said
- Settings of the policy: `models.policy.allowedModels`, `.personalChoice`, `.privateData`, `models.budget.monthlyLimit`, `.personMonthlyLimit`, `.warnPercent`, `.interactive`, and a person's `models.personal.model`
- Events: `models.connection.changed`, `models.use.changed`, `models.policy.changed`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| A1.1 | Contracts; `models` in the manifest, checked at start | done |
| A1.2 | Connections from presets, sealed keys, test, model lists and capabilities; defaults by kind | done |
| A1.3 | Calls through the SDK on W14's queues, fallbacks, usage records; the Admin pages (AI-01 to AI-03) | done: `apps/api/src/models.test.ts`, `tests/models.spec.ts` |
| A2 | Policies by organization and person, where data may go, budgets and quotas (AI-04 to AI-06) | in progress: built, `apps/api/src/model-policies.test.ts` on SQLite and PostgreSQL, `modules/models/server/policy.test.ts`, `tests/models.spec.ts`; prompts kept for diagnosis not built |
| A4 | The preset for the company's own model servers; `services/llm` and its catalog (AI-08) | planned |
| A6 | Features an administrator turns on: declared in manifests with what they send and when they run, off by default, a kind's default as a proposal, the Features page in place of Uses, the quick set-up, the notice for a new feature, and the move that keeps on what an organization uses ([decision 0054](../../docs/decisions/0054-ai-features-are-turned-on.md), AI-01, AI-03, AI-10) | planned |
| A5 | Dedicated services: declared by a feature's manifest, configured on the feature's Admin page, called through `ModelService`; the machine translation presets leave Connections ([decision 0053](../../docs/decisions/0053-automatic-translation-and-dedicated-services.md), AI-09) | planned |
| V1 | The voice endpoint, `streamTranscribe`, the OpenAI realtime and OpenAI-compatible engines, the voice settings, usage in seconds and the audit (with `VoiceInput` in client-core) | done. The speech service and both server adapters are implemented |
| V4 | The device as an engine: its sessions started, limited and audited here; the organization's switches for the device and for the vendor's service | done: `apps/api/src/voice.test.ts` on SQLite and PostgreSQL (VAT-11, VOI-007), `tests/voice-device.spec.ts` |
| V5 | Tidying what was said: the use `models.voiceTidy`, the organization's list `models.voice.tidy`, `models.voice.tidy` with its check that nothing is added. Reading aloud: `ModelService.speak`, the speech engine, the voice and the limit, `models.speech.get` | done: `apps/api/src/voice-tidy.test.ts` and `apps/api/src/copilot-speech.test.ts` on SQLite and PostgreSQL (V5-01 to V5-03, V5-05, V5-06), `server/tidy.test.ts`, `server/calls.test.ts` |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No other module imports an SDK for models, holds a model's key or names a provider
- A key never reaches a browser, a log or an answer
- A fallback satisfies the same policy as the model it stands in for
- What is sent to a model was filtered by the caller's permissions first; an answer grants nothing
