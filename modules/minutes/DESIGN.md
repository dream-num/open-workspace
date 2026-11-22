# Meeting minutes: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`server/`, planned until R7.

## Contracts

The actions on its artifacts and who may do them are the core's (`platform/core/src/call.ts`): Generating, reading, editing and sharing minutes are separate actions: an editor of the transcript has them generated, their manager shares them.

## Open

- Everything of R7: the requirements' section 8 is its design.
