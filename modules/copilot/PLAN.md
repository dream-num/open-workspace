# Copilot: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## C1.1: Contracts and profiles

Needs: W6.

1. Define the versioned profile record, update schema and configuration declaration for organization and personal scope.
2. Register the setting when the module starts and connect authorized profile reads and updates to the configuration service.
3. Show the effective source and lock in settings and verify persistence on both databases.

Proves: SAT-03. The contract tests exercise the existing configuration service's personal override, source, version conflict and organization lock.

## C1.2: Context and acting

Needs: W5, W9.

1. The envelope, its checking on the server, a provider for sheets
2. Runs, their states and records

Proves: SAT-02, SAT-04.

## C1.3: An agent and the panel

Needs: C1.2.

1. Compare runtimes against the experience table and choose one
2. The side panel with streaming, tool calls shown, confirmation, stopping

Proves: SAT-01, SAT-05.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
