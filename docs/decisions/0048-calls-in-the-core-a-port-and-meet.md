# 0048 Calls: their contracts in the core, a port to them, and Meet drawing them

Date: 2026-11-22. Status: accepted. Settles how R1 to R4 put [the requirements on calls](../requirements-rtc-meet.md) into the parts the repository has, beside [decision 0015](0015-calls-meetings-and-minutes.md) and [decision 0016](0016-heavy-work-optional-and-queued.md).

## Context

The requirements put the call types in `modules/rtc/contracts` and the page's WebRTC session in `modules/rtc/client`, which Chat and Meet use (RTC-004, section 2). The boundary check (`scripts/boundaries.mjs`) lets a module's sides depend on their own module's contracts and on nothing of another module's, and what two modules both need goes into a core. Chat and Meet start calls; recording asks who someone is in a call; the page of Chat and the page of Meet would both draw one.

## Decision

1. **The contracts of calls are in the core**: `platform/core/src/call.ts` holds the shapes, their schemas, the state machines, the actions and who may do them, the policy of artifacts, the admission decision, the join grant and the signaling protocol. They are what the page, the server, Chat, Meet, recording and the native apps share, which is what the core is for.
2. **Other modules reach calls through a port**, `CALLS` in `platform/server-core/src/calls.ts`, which the RTC module provides. A module that calls start from registers the admission rules of its origin type (`meet.meeting`, `meet.call`, later `chat.conversation`); RTC asks them at every join and enforces the answer down to the media (RTC-022). Calling RTC's capabilities through the catalog instead would have left starting a call of any origin open to every caller.
3. **Meet's page draws calls.** The WebRTC session over mediasoup's client and the call screen are in `modules/meet/client`; a call of any origin opens at `#/meet/call/<id>`, as Google Chat opens a call in a Meet window. There is no `modules/rtc/client`: neither Chat's nor Meet's page could import it.
4. **The media service is reached over HTTP**, each request signed with the shared secret over a fresh timestamp, never by a browser; the workspace renews each endpoint's lease every two seconds for five, so media stops when it stops vouching for it (RTC-025). A WebSocket or gRPC channel would have kept a connection to watch for no gain at this size.
5. **A signaling session that opens again starts the endpoint's media afresh**: the old session's transports are closed and the client sets up new ones, rather than the new session taking over transports it did not make. A failed transport within a session is restarted by ICE (RTC-034).
6. **Recording in R1 settles who may do what**: the one who starts a recording owns it, and anyone else, other hosts and administrators included, reaches it once shared (RTC-027). The recorder's protocol is sketched as start and stop; R5 settles the rest. Transcription and minutes stay planned places until R6 and R7, with their rules already in the core.

## Consequences

- Without Meet installed, Chat's calls run on the server and for programs, and Chat's page has no call screen of its own (RTC-001, in part). Moving the session into `platform/client-core`, or a contribution point that lets an app register a call screen, gives it one; that is a change of the platform for whoever builds calls in Chat.
- Every module that starts calls registers its origin's rules while it starts; a call whose origin's module is not running cannot be joined, and says so.
- `services/media` speaks the protocol in its README; another engine stands in for it by speaking the same.

## Open

- Whether the call screen moves into the client core when Chat builds its calls (M1), or Chat links to Meet's.
- Whether a deployment of several API machines shares the join grant key through `rtc.grantKey` alone, or through the cluster's secrets (N2).
