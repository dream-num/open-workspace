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

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
