# Models

The only place in the workspace that calls a model: connections to providers, relays and the company's own model servers; the models they offer; the uses other modules declare; the policies, budgets and usage of each organization; and the administrator's pages for all of it.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | A1, A2, A4, in the [roadmap](../../docs/roadmap.md#models); A3 makes the `translation` module beside it; V1 and V4 add voice input ([roadmap](../../docs/roadmap.md#voice-input)) |
| Requirements | AG-05, COP-07, COP-08, CFG-04, CFG-05, ADM-02, ADM-05, NFR-02, GLB-054 to GLB-057; RTC-043 and RTC-046 through it |
| Read first | [Models](../../docs/design/models.md), [decision 0018](../../docs/decisions/0018-models.md), [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md); for voice input [its design](../../docs/design/voice-input.md) and [decision 0025](../../docs/decisions/0025-voice-input.md) |
| Depends on | `platform/*`, `modules/admin`; `modules/organization`, `modules/authorization` and `modules/region` for A2 |
| Today | Its place (`pnpm new:module`): `server/`, which starts and does nothing yet, and `client/`, which adds no Admin page yet. Nothing in the workspace calls a model. |

## Owns

- `ModelConnection`, `ModelInfo`, `ModelUse`, `ModelPolicy`, `ModelUsage`
- The providers inside: the Vercel AI SDK's, and adapters for machine translation services
- Admin › Apps › AI models

## Offers to others

- `ModelService`: `generate`, `embed`, `transcribe`, `streamTranscribe`, `translate`, `available`
- The voice endpoint: `POST /workspace-api/models/voice/sessions`, the WebSocket `/workspace-api/models/voice` and `POST /workspace-api/models/voice/transcriptions`, on the protocol in `platform/core`
- The manifest's `modelUses`, read at start like settings and events
- `models.connection.test`, `models.usage.list`, administrative and not offered over MCP

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| A1.1 | Contracts; `modelUses` in the manifest, checked at start | planned |
| A1.2 | Connections from presets, sealed keys, test, model lists and capabilities; defaults by kind | planned |
| A1.3 | Calls through the SDK on W14's queues, fallbacks, usage records; the Admin pages (AI-01 to AI-03) | planned |
| A2 | Policies by organization and person, where data may go, budgets and quotas (AI-04 to AI-06) | planned |
| A4 | The preset for the company's own model servers; `services/llm` and its catalog (AI-08) | planned |
| V1 | The voice endpoint, `streamTranscribe`, the OpenAI realtime and OpenAI-compatible engines, the voice settings, usage in seconds and the audit (with `VoiceInput` in client-core) | planned |
| V4 | The device as an engine: its sessions started, limited and audited here | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No other module imports an SDK for models, holds a model's key or names a provider
- A key never reaches a browser, a log or an answer
- A fallback satisfies the same policy as the model it stands in for
- What is sent to a model was filtered by the caller's permissions first; an answer grants nothing
