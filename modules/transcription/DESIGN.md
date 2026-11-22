# Transcription: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`server/`, planned until R6.

## Contracts

The actions on its artifacts and who may do them are the core's (`platform/core/src/call.ts`): Creating, reading, editing and exporting a transcript are separate actions: an editor of the recording has it transcribed, a viewer of the transcript reads it.

## Open

- Everything of R6: the requirements' section 8 is its design.
