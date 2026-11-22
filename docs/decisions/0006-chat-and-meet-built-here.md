# 0006 Chat and Meet are built here, and what is heavy is Rust

Date: 2026-11-20. Status: accepted. Replaces item 2 of [0003](0003-requirements-baseline.md) for chat and meetings, and adds to [0001](0001-stack.md). For Meet, [0015](0015-calls-meetings-and-minutes.md) adds the media process and the engine for speech, and replaces package M2. For heavy engines, the one install of item 4 and the first criterion of item 5 are replaced by [0016](0016-heavy-work-optional-and-queued.md): they are optional services reached by URL. By [0019](0019-licenses.md), Meilisearch in the table of engines means only its Community Edition (MIT).

## Context

[0003](0003-requirements-baseline.md) put all communication modules behind connectors first: contracts, then the services a customer already has, and implementations of our own only on demand. The requirements say the same in phases: connecting to a company's chat and meetings is P1 (COM-03, COM-04), self-hosted ones are P2 (COM-05). The supplement then named Workspace Chat as a tool of its own.

The owner of the project decided that Chat and Meet are built by this project, with open-source products such as Nextcloud Talk as references, and that modules which cost performance use Rust, taking large existing open-source engines where there are some.

## Decision

1. **Chat and Meet are modules this project builds and ships.** Each has its contract (COM-08) and our own implementation as the default provider. Connecting a company's existing chat or meeting service stays possible as another provider of the same contract. Mail, contacts and calendar stay as 0003 put them: contracts first, the customer's services first.
2. **They stay optional.** The file suite works without them (COM-01, AT-20), and neither is needed for a first installation.
3. **Their people, data and permissions are the workspace's.** Organization, members and groups; rooms and meetings as resources registered with the authorization service, which keep their own meaning of access (AUTH-13); the workspace database in both of its forms, with one exception noted below for the messages of Chat; audit and retention from the platform. A file shared in a chat or a meeting is a reference and grants nothing (MOD-05). Chat does not depend on Copilot or AG-UI (SUP-01).
4. **What is heavy is Rust.** This sharpens 0001, which allowed Rust "only as an engine behind a TypeScript interface": whatever forwards media, transcodes, indexes, or delivers messages at scale is such an engine and is Rust. An existing open-source engine is taken where one passes the evaluation below; otherwise it is written here. A non-Rust engine is used only when no Rust one passes, and that is recorded as an exception. Everything else stays TypeScript. An engine comes with the product's one install: nobody who installs the workspace sets up a second service for it.
5. **An engine is evaluated on**: installing with `pnpm install`, which means prebuilt binaries for the supported platforms on the public registry; a license that allows shipping it with this project; public releases ([0005](0005-public-releases-only.md)); active maintenance; running on the single machine of the light tier; an interface narrow enough to sit behind a provider. A reference product under a copyleft license, such as Nextcloud Talk, is read for its design and not copied.

## Candidates

To be evaluated when each package starts. What is said of each was checked on the date above.

| Need | Candidates | Note |
| --- | --- | --- |
| Forwarding media in Meet | **mediasoup**, chosen by the owner on 2026-11-20: an npm package that fetches a prebuilt worker for the platform, ISC, mature. Its worker is C++, so this is the recorded exception to item 4 | LiveKit (Go, Apache-2.0) is mature too, but it is a server of its own and does not install with npm; it stays possible as a provider for large installations. The Rust options (atm0s-media-server, the `sfu` crate of webrtc-rs, building on str0m) are younger and would need their binaries packaged here |
| Chat | **Matrix**, proposed by the owner on 2026-11-20: the interface and the module are built here, and messages are carried by `matrix-js-sdk` in the client and Tuwunel, a Rust homeserver under Apache-2.0, behind a provider. It is adopted once the verification of package M1 passes ([the plan](../../modules/chat/PLAN.md)) | It gives what would otherwise be written here: syncing, history, sending with retries, several devices, receipts, and an open standard. It costs three things the verification has to settle: Tuwunel is a server of its own, so it has to come with the product's one install and be started by it; messages live in its own store and not in the workspace database, an exception to [0004](0004-postgresql.md); one homeserver serves one organization. If the verification fails, the provider is written here on the workspace database behind the same contract |
| The product to learn from | Nextcloud Talk | Design only |
| The isolated runtime for Workspace Script and for building sites | Deno, which is Rust and denies network and files unless they are given | |
| Search, when it outgrows the database | Tantivy, Meilisearch | |

## Consequences

- Two packages join the roadmap after the platform: Chat, then Meet. Both need organizations and members (W4), authorization (W5) and events (W7).
- Meet adds a kind of process, the media engine, and what a deployment needs around it: public addresses for media, a relay for networks that block direct media, storage for recordings.
- The requirements' phases for COM-03 to COM-05 are overtaken for chat and meetings by this record; their content still holds.
- For Meet, Rust, one install and maturity could not all be had. The owner chose one install and maturity: mediasoup. The exception is recorded here, and package M2 confirms it against a real meeting.

## M1.0 evidence for the owner decision, 2026-11-22

**Recommendation: no to the direct-client Matrix provider with Tuwunel.** Tuwunel 2.0.0 with `matrix-js-sdk` 45.1.0 passed the live thread, read-position and retry probes. An authenticated member with zero pre-join history still received a search count for 25 earlier messages, which fails the history boundary in CHAT-004 and CAT-06. Native suspension also left existing sessions able to sync and required separate membership and device revocation. The [verification report](../../modules/chat/VERIFICATION.md) records the results and their limits.

The proposed next step is the workspace-database fallback already described above. The owner decides the provider before M1.1 freezes the contract. Record that choice in a new decision record.
