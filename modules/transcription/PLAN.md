# Transcription: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## R1: Its place

- [x] The module's place and its feature (`module.json`), which requires the one before it and the models module
- [x] The rules of its artifacts, in the core, tested in `platform/core/src/call.test.ts`

## R6

- [ ] the use `transcription.speech` of the models module, the transcription queue, the optional local speech service `services/speech`, revisions and time anchors, diarization

Proves: RAT-23, RAT-24, RAT-37 to RAT-39.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
