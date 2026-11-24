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

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
