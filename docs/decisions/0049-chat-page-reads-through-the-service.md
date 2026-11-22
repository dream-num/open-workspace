# 0049 The Chat page reads and writes through the Chat service

Date: 2026-11-22. Status: proposed by M1, open for the owner. Changes how the client reaches the homeserver in the [Chat design](../../modules/chat/DESIGN.md#how-it-works); keeps Matrix with Tuwunel ([0006](0006-chat-and-meet-built-here.md)) and the Workspace-controlled search of [0039](0039-controlled-chat-search.md).

## Context

The design had the Chat client load `matrix-js-sdk` and synchronize with the homeserver through an allowlisted Matrix ingress, with a session issued for the signed-in person, while search, the API, MCP and flows went through Workspace capabilities. M1 had to build the page, the capabilities for programs, the history grants of CHAT-004, the restricted file cards of CHAT-040, guests and their ceilings (decision 0026) and the return from a file to its thread, and the live channel K2 already delivers the workspace's events to the page.

An ingress in front of the homeserver has to allow exactly the SDK operations M1.1 authorizes, cut off requests when a member is suspended, keep search and every legacy API version off it, and still apply the per-member history grant that Matrix cannot express (0039). Each of those is a rule the Chat service already applies to its capabilities.

## Decision

1. **One way in for people and programs.** The page calls the same Chat capabilities programs call: conversations, messages, threads, reads, files and search. Each runs through the execution pipeline, which asks who is calling and what they may do, and applies the history grant, the guest rules and Drive's permission on each card.
2. **The SDK runs in the provider only.** `matrix-js-sdk` (45.1.0) lives in `modules/chat/server/providers/matrix.ts` and is loaded once an organization has a homeserver. It signs people in with the homeserver's JWT login, and the service account of the organization creates rooms, sets membership and power levels, and reads the room stream. The page's bundle carries no SDK and no homeserver credential, and the homeserver needs no public origin at all.
3. **Live updates are workspace events.** The provider's stream is projected once into the workspace's index and published as `chat.*` events (CAT-05); the page receives them over K2 and reads what changed through the capabilities. The same events serve audit, flows, subscriptions and, later, phone notifications (K3).
4. **Read positions are the workspace's.** The main timeline and each thread keep a read position in the workspace's database, by the message positions the projection assigns, so that unread counts, the launcher count and notifications come from one place (CHAT-030, CHAT-031).

## Alternatives

- **The SDK in the page, behind an ingress**, as designed. It gives the SDK's own sync, local echo and retry, and less load on the workspace server. It needs the ingress and its allowlist, a session per person handed to the browser, and the history grant and guest rules applied a second time in front of Matrix. It remains possible later for the timeline alone, behind the same capabilities for everything else.
- **A provider on the workspace database.** Still the fallback of 0039; nothing here depends on Matrix beyond the provider.

## Consequences

- The workspace server carries every message a page reads. The load test of CHAT-122 and CHAT-128 (CAT-27, `tests/perf`) has to measure it before release; the SQLite paging probe covers the conversation size, and the deployed concurrent workload remains to be measured.
- Sending offline, retrying and showing a message before the server confirms it are the page's own work (`modules/chat/client/local.ts`), keyed by the message id a client chooses, which the service accepts once.
- Read receipts are not written to Matrix, so another Matrix client does not see what was read in the workspace. Matrix clients are not supported for conversations of the workspace.
- Revoking a member needs no ingress cutoff: the page has no homeserver session, and the provider's own sessions for that person are logged out when they are suspended (CHAT-005).
