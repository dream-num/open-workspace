# Meeting minutes: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## R1: Its place

- [x] The module's place and its feature (`module.json`), which requires the one before it and the models module
- [x] The rules of its artifacts, in the core, tested in `platform/core/src/call.test.ts`

## R7

- [ ] structured summaries through the use `minutes.summary` of the models module, evidence, Docs and Markdown, a person's edits protected, the minutes queue

Proves: RAT-25 to RAT-27.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
