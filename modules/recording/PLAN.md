# Recording: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## R1: Its rules

- [x] Starting and stopping, a host's acts where the organization allows; reading, exporting and sharing by owner and grants; each refusal audited as its own act
- [x] The repository on both databases, and the recorder told to start and stop

Proves: RAT-12 for recordings (`apps/api/src/calls.test.ts`), and the policy of every artifact (`platform/core/src/call.test.ts`).

## R5: Recording and playback

Needs: R3, R4, W7, W11, W14.

- [ ] The optional recorder service `services/recorder` on an LGPL build of FFmpeg, receiving tracks through a PlainTransport the media service opens
- [ ] Separate tracks on one timeline, segments and the manifest, `ready`, `partial` and `failed` by what was checked
- [ ] Private storage behind `BlobStorage`, playback and export through an authorizing proxy, the recording queue

Proves: RAT-18 to RAT-22.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
