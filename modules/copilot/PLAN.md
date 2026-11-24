# Copilot: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## C1.1: Contracts and profiles

Needs: W6.

1. The contracts package; `AgentProfile` kept as configuration with organization and personal scope. Done: `contracts/`, `server/profile.ts`, Admin's forms for the organization's items and the panel's agent.md for the person's.

Proves: SAT-03 (`apps/api/src/copilot.test.ts`, `tests/copilot.spec.ts`).

## C1.2: Context and acting

Needs: W5, W9.

1. The envelope, its checking on the server, a provider for sheets. Done: the envelope in `platform/core/src/surface.ts`, `server/context.ts`, the sheets editor's `surface`.
2. Runs, their states and records. Done: `server/runs.ts`, migration 40.

Proves: SAT-02, SAT-04 (`apps/api/src/copilot.test.ts`, `tests/copilot.spec.ts`).

## C1.3: An agent and the panel

Needs: C1.2.

1. Compare runtimes against the experience table and choose one. Done: pi-agent-core ([decision 0041](../../docs/decisions/0041-agent-runtime-pi.md)), `server/providers/pi.ts`.
2. The side panel with streaming, tool calls shown, confirmation, stopping. Done: `client/`, the side panel of client-core.

Proves: SAT-01 (`apps/api/src/copilot.test.ts`), SAT-05 (`apps/api/src/agui.test.ts`).

## V2: Voice input in the composer

Needs: V1 (the shared voice input in `platform/client-core/src/voice/` and the models module's voice endpoint), C1.

1. The use `copilot.voice`, declared in the manifest, so that the voice endpoint serves the composer and an administrator chooses its model. Done: `server/index.ts`, `COPILOT_VOICE_USE` in the contracts.
2. A prompt says how it was given: `input` on `copilot.run.start` and `copilot.run.steer`, kept with the run and carried by `run.started`, `steered` and the event `copilot.run.started`. Done: `contracts/runs.ts`, `server/runs.ts`, `server/capabilities.ts`, migration 41 in `platform/database`.
3. The composer: `VoiceInput` in the panel and on the page, Send sending as typed text is sent at that moment, Stop leaving the text to review, the microphone mark on a spoken prompt. Done: `client/Conversation.tsx`, `client/store.ts`, `client/copilot.css`.

Proves: VAT-01, VAT-02 as a person sees them (`tests/copilot.spec.ts`, "voice input in the composer"); what a program does of them over HTTP and MCP on both databases (`apps/api/src/copilot.test.ts`); the run and its store (`server/runs.test.ts`, `server/testing.ts` against memory, SQLite and PostgreSQL).

## V5: Tidied transcripts and answers read aloud

Needs: V1 (the shared voice input), V2 (it in the composer), A1 (the models module), and this package's steps in [the models module](../models/PLAN.md#v5-tidying-and-reading-aloud), which come first.

1. The speech contracts: the use's name, a person's choice, an answer as audio, and `spokenText`, what a voice reads of an answer. Done: `contracts/speech.ts`.
2. The server: the use `copilot.speech` and the setting `copilot.readAloud` in the manifest; `copilot.run.speak`, `copilot.speech.get` and `copilot.speech.set`. Done: `server/speech.ts`, `server/capabilities.ts`, `server/index.ts`.
3. The composer: the words said sent to the tidying capability, the answer held as a proposal with the words as said, Undo. Done: `client/tidy.ts`, `client/Conversation.tsx`.
4. Reading aloud in the page: the button under an answer, the person's choice in the voice input's menu, the speech model or the device's voice as the workspace says, and everything that ends a reading. Done: `client/speech.ts`, `client/store.ts`, `client/Conversation.tsx`.

The package has scenarios of its own, from VOI-013 and VOI-022 of [requirements-voice-input.md](../../docs/requirements-voice-input.md) and section 7 of the [voice design](../../docs/design/voice-input.md#7-copilot). V5-01 to V5-03, V5-05 and V5-06 are the models module's and are in [its plan](../models/PLAN.md#v5-tidying-and-reading-aloud); Copilot's are:

| Id | Scenario | Requirements | Held by |
| --- | --- | --- | --- |
| V5-04 | With tidying on, what was said waits in the composer tidied, with the words as said beside it; Undo brings them back; nothing is sent until Send, and what is sent is marked as spoken; the model saw the words said and nothing typed around them. A transcript the model left as it was, or an answer with words that were not said, goes as it would without tidying | VOI-013, VOI-002, VOI-020 | `client/tidy.test.ts`; `tests/copilot.spec.ts`, "tidied transcripts and answers read aloud (V5)", written and not run |
| V5-07 | Only the answer's text reaches the voice, without Markdown's marks and code: no call Copilot made, nothing a call gave back, no prompt; another person's run is not found; a run still working, or without text, is refused and no model is called | VOI-022, VOI-011 | `contracts/speech.test.ts`, `server/speech.test.ts`; `apps/api/src/copilot-speech.test.ts` over HTTP and MCP on SQLite and PostgreSQL |
| V5-08 | Reading each new answer is off until a person turns it on for themselves, over HTTP and MCP; one person's choice is theirs alone; an organization's lock holds | VOI-022, VOI-040 | `server/speech.test.ts`; `apps/api/src/copilot-speech.test.ts` on both databases |
| V5-09 | Without a speech model the device's own voice reads an answer when its person asks: the answer's text alone, by a voice that stays on the device, with nothing sent to the server; nothing is read unasked; reading stops on the stop control, on typing, on a new prompt and on leaving. A device whose only voice is its maker's service, or an organization that turned engines on the device off, reads nothing, and the button says why | VOI-022, VOI-007, VOI-010 | `tests/copilot.spec.ts`, written and not run |
| V5-10 | With a speech model the answer is read by it, its text alone, with the organization's voice; a person who chose to have answers read hears each new one as it arrives, until they turn that off | VOI-022, VOI-040 | `tests/copilot.spec.ts`, written and not run |

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
