# Calls (RTC): implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## R1: Contracts and permissions

- [x] The models and their schemas, the state machines, the actions and roles, the policy of artifacts, the join grant, the signaling protocol (`platform/core/src/call.ts`)
- [x] The settings of section 9.1 and 9.2, each with its source, and the events of section 10
- [x] The places of rtc, recording, transcription and minutes, and their features (`module.json`)

Proves: RAT-12 (`apps/api/src/calls.test.ts`, `platform/core/src/call.test.ts`), RAT-36 (`apps/api/src/calls.test.ts`), the checks of RAT-10 that need no media (`server/service.test.ts`).

## R2: Calls

- [x] Direct and group calls, ringing over the live channel, answering on one device, declining, cancelling, expiring
- [x] The waiting room, host acts, the lock and the publishing rules; leaving is not ending
- [x] Several devices: one seat, listening, hand-over; a refresh comes back to the same endpoint

Proves, with Meet: RAT-03, RAT-04, RAT-07, RAT-08 (`server/service.test.ts`, `server/signaling.test.ts`, `apps/api/src/calls.test.ts`, `tests/calls.spec.ts`).

## R3: Media and signaling

- [x] The signaling gateway and its limits; ownership of transports, producers and consumers; the epoch
- [x] The media service (`services/media`) and its client; operations looked up after a lost answer
- [x] The page's session over mediasoup-client (`modules/meet/client/call`)

Proves: RAT-09, RAT-10, RAT-13 (`server/signaling.test.ts`, `services/media/src/rooms.test.ts`); RAT-14 in Chrome only, with VP8 and H.264 offered, and a codec a device cannot receive refused with `unsupported` (`services/media`). Safari, iOS and other browsers are R9's matrix.

## R4: Network and recovery

- [x] TURN credentials by the TURN REST API, STUN and TURN servers checked from the server (`rtc.deployment.check`)
- [x] Leases renewed for connected endpoints; revocation reaching media; a media service that restarts gets its calls placed again
- [x] Devices refused, missing, busy or switched; a share stopped by the browser closes its track; ICE restarts

Proves: RAT-06 and RAT-17 (`tests/calls.spec.ts`), RAT-11 (`tests/calls.spec.ts`, `services/media/src/rooms.test.ts`). RAT-16 needs a TURN server and a network that blocks UDP: the credentials, the ICE servers handed to the page and the checks against a STUN responder and a TCP listener standing in are tested (`server/turn.test.ts`); media relayed through coturn over TCP and TLS is to be verified on a real deployment (R9).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
