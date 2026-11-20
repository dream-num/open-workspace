# 0006 Chat and Meet are built here, and what is heavy is Rust

Date: 2026-11-20. Status: accepted. Replaces item 2 of [0003](0003-requirements-baseline.md) for chat and meetings, and adds to [0001](0001-stack.md).

## Context

[0003](0003-requirements-baseline.md) put all communication modules behind connectors first: contracts, then the services a customer already has, and implementations of our own only on demand. The requirements say the same in phases: connecting to a company's chat and meetings is P1 (COM-03, COM-04), self-hosted ones are P2 (COM-05). The supplement then named Workspace Chat as a tool of its own.

The owner of the project decided that Chat and Meet are built by this project, with open-source products such as Nextcloud Talk as references, and that modules which cost performance use Rust, taking large existing open-source engines where there are some.

## Decision

1. **Chat and Meet are modules this project builds and ships.** Each has its contract (COM-08) and our own implementation as the default provider. Connecting a company's existing chat or meeting service stays possible as another provider of the same contract. Mail, contacts and calendar stay as 0003 put them: contracts first, the customer's services first.
2. **They stay optional.** The file suite works without them (COM-01, AT-20), and neither is needed for a first installation.
3. **Their people, data and permissions are the workspace's.** Organization, members and groups; rooms and meetings as resources registered with the authorization service, which keep their own meaning of access (AUTH-13); the workspace database in both of its forms; audit and retention from the platform. A file shared in a chat or a meeting is a reference and grants nothing (MOD-05). Chat does not depend on Copilot or AG-UI (SUP-01).
4. **What is heavy is Rust.** This sharpens 0001, which allowed Rust "only as an engine behind a TypeScript interface": whatever forwards media, transcodes, indexes, or delivers messages at scale is such an engine and is Rust. An existing open-source engine is taken where one passes the evaluation below; otherwise it is written here. A non-Rust engine is used only when no Rust one passes, and that is recorded as an exception. Everything else stays TypeScript.
5. **An engine is evaluated on**: a license that allows shipping it with this project; public releases ([0005](0005-public-releases-only.md)); active maintenance; running on the single machine of the light tier; an interface narrow enough to sit behind a provider. A reference product under a copyleft license, such as Nextcloud Talk, is read for its design and not copied.

## Candidates

To be evaluated when each package starts. What is said of each was checked on the date above.

| Need | Candidates | Note |
| --- | --- | --- |
| Forwarding media in Meet | mediasoup: a C++ worker with a Rust crate, ISC. atm0s-media-server: a media server in Rust. The `sfu` crate of webrtc-rs: Rust, a release candidate in mid-2026. Building on str0m, a WebRTC library in Rust | The most widely used open-source media server, LiveKit, is not Rust. It is the fallback if no Rust option passes |
| Chat | Built here in TypeScript on the workspace database, with a Rust gateway for delivering messages once measurement asks for one | The open standard for chat is Matrix, and there are Rust homeservers under Apache-2.0 (Tuwunel, Continuwuity). Speaking Matrix at the edge, for federation and bridges, is a later option. Using a homeserver as the store would put members, permissions and data outside the workspace database |
| The product to learn from | Nextcloud Talk | Design only |
| The isolated runtime for Workspace Script and for building sites | Deno, which is Rust and denies network and files unless they are given | |
| Search, when it outgrows the database | Tantivy, Meilisearch | |

## Consequences

- Two packages join the roadmap after the platform: Chat, then Meet. Both need organizations and members (W4), authorization (W5) and events (W7).
- Meet adds a kind of process, the media engine, and what a deployment needs around it: public addresses for media, a relay for networks that block direct media, storage for recordings.
- The requirements' phases for COM-03 to COM-05 are overtaken for chat and meetings by this record; their content still holds.
- The choice of a media engine is the first place where "Rust" and "the most mature option" may point in different directions. The evaluation says which way it went and why.
