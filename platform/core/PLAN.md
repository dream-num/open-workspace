# Core contracts: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become a package

1. Create the package with an `exports` map; nothing outside may import its files directly
2. Move what is not about files out of `platform/core/src/api.ts`: users, sessions, server status. The file model stays here ([decision 0011](../../docs/decisions/0011-file-model-is-the-platforms.md)); what only Drive uses (its routes for uploads, conversion and the catalog import) moves to `modules/drive/contracts` when that package is made
3. Keep `platform/core/src/` as a re-export until the last importer is moved, then remove it

Proves: `pnpm check` with the boundary rules read from package exports.

Can run beside: D1.

## W2: The models

Needs: W1.

1. Write the schemas and derive the types: ids, `ResourceRef`, `ExecutionContext`, capability, event, configuration and admin contribution models
2. The error set, with one mapping to HTTP statuses and one to MCP results
3. The contract kit, used first by `platform/database`

Proves: A round trip through every schema; the kit run against a fake implementation.

Can run beside: D1, and W2 of `platform/server-core`.

## OD1: File parts

Needs: nothing. The first step of OD1, merged before the sides that meet in it are built.

1. `file-parts.ts`: `FilePart` with its JSON Schema, `FILE_PART_NAME`, the capability ids, the event's definition, the query parameters a part's bytes travel with, and how a media type and a file name are kept. Done
2. `api.ts`: the routes `fileParts` and `filePart`. Done

Proves: the schema takes a part and refuses what is not one, a name is one path segment, a media type and a file name are kept plain, in `src/file-parts.test.ts`.

Used by: `modules/drive` (the server), `platform/client-core` (the page), `platform/server-core` (the documents port).

## OD2, step 4: Freeing a file's space

Needs: OD1's contracts. It takes out what the dropped first step had added, which nothing used ([on #1287](https://github.com/dream-num/open-workspace/issues/1287#issuecomment-7602535788)).

1. `file-parts.ts`: `fileSpaceOperations`, the schemas of what a file takes (`FileSpace`) and of what freeing removed (`FileSpaceFreed`), and `fileSpaceFreedEvent`. Done

Proves: the schemas and the event's description, in `src/file-parts.test.ts`.

Used by: `modules/drive` (the server and the page).

## X7.1: Errors a caller can act on

The core step for [decision 0035](../../docs/decisions/0035-ways-in-for-agents.md) adds optional structured details, next actions and retry advice to the error body, a JSON Schema, and a public projection from a thrown workspace refusal. `src/errors.test.ts` checks both the original two-field form and the enriched form.

The following X7 steps carry those fields through protocols and the command line and have domains supply actionable guidance. AGT-14 through AGT-16 exercise those paths end to end.

## R1 call contracts

Calls, scoped grants, artifact resources and their state machines are available under `./call` and `./call-artifacts`. Their schema and role tests live beside the contracts.

## V1 voice protocol

The public `@open-workspace/core/voice` entry defines session requests, the `open-workspace.voice.v1` WebSocket subprotocol and whole-recording requests. It also contains the segment-joining and cursor-insertion rules for Latin and CJK text. Protocol tests live beside the source. See the [voice design](../../docs/design/voice-input.md) for the frame sequence and [V1](https://github.com/dream-num/open-workspace/issues/36) for qualification.

## AP8.1 Outside chat platforms

The [contract](src/chat-platform.ts) separates signature verification, reading a delivery and building requests for a sender (AGP-089). Mentions carry the installation for the delivery claim and the speaker's own platform team for account linking. Ignored deliveries carry fixed codes for logs and counters. The caller supplies the task state and the text to display. Each connector runs the [server-core contract tests](../server-core/src/testing/chat-platform.ts) against its own fixture. [Slack](../../connectors/slack/README.md) runs them first.

## AP9 What Feishu adds to the connector interface

Three additions, each optional or with a default, and then the credentials every connector declares ([AP9](https://github.com/dream-num/open-workspace/issues/469)):

- [x] `open(delivery, secret)` for a platform that encrypts its deliveries. The caller verifies first, then reads the plain delivery it returns.
- [x] `authorize(credential)` and `authorized(response)` for a platform whose stored credential is exchanged for a short-lived bearer. That one request carries the credential, so it has a type of its own, `PlatformCredentialRequest`, which the caller never queues.
- [x] `sent(response, request?)` also receives the request it answers, for a platform whose answer to an edit names no message.
- [x] `credentials` and `sendsWith`: a connector declares what an installation keeps, as an ordered list of `{ id, secret }`, and which of them requests are sent with. `verify`, `open` and `authorize` take the values by those ids, the installation's update takes a map, and its view lists each declared credential with whether it is set. Slack declares its two, and the two fixed fields are gone.
- [x] `installationFrom`: a connector may name the credential its installation's id is taken from, so the id is entered once. The installation's `installation` and `requestUrl` and the manifest's address are absent until it is, and `PlatformManifestOptions.requestUrl` is optional.

## AP10 What DingTalk adds to the connector interface

Four additions, each optional, for a platform that signs only the time of a post and has no call that says who the robot is ([AP10](https://github.com/dream-num/open-workspace/issues/494)):

- [x] `signatureId(delivery)` for a platform whose signature covers its time and not the body. The caller takes the signature with the first delivery that carries it, and a second delivery under it makes nothing.
- [x] `bearerHeader` for a platform that reads its bearer from a header of its own, as it is, rather than `Authorization: Bearer`. A request the connector builds names neither.
- [x] `identify(credentials?)` is given the installation's credentials that are no secret, for a platform whose call names one of them, and `identified(response, request?)` also receives the request it answers, for a platform whose answer does not name the bot.
- [x] The contract kit checks each: a changed body carries the signature of the delivery it was taken from, the bearer's header is a header name that no request names, and identification is asked with the credentials that are no secret.

## AP8.2 Chat platform installations

- [x] The installation capabilities, public receipt route and two event definitions are published under `./chat-platform-installations`. The API tests exercise the contract through HTTP and MCP.

## AP1: Grants bound to acts and resources

- [x] Step 1. Publish grant item and request schemas and calculate grant durations (AGP-020, AGP-023, AGP-032).
- [x] Step 2. Include the requested item, its permitted durations, initial choice and optional display name in the consent view (AGP-023, AGP-032).
- [x] Step 3. Require every capability to declare acts and resource kinds from `./grant`. Select a conditional act when its input property is present with any value except `false` (AGP-024, AGP-025).

## OD3: The shared picker and sending files

Needs: OD1. Settled with the owner in [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), points 5 to 7.

1. `file-sending.ts`: upload places and folders, the record of where a file was sent and its event, the recipients and the answer of the access check, the picker's options and result. Done

Proves: `src/file-sending.test.ts`. Leaves for OD4: the Source filter and `source:` of Drive's query line, which will read `SentPlace`'s app and place.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## X7 agent access

Capabilities may declare discovery toolsets. Error guidance identifies named capabilities for the HTTP, CLI and MCP adapters. See [the MCP guide](../../docs/guides/mcp.md#connect-a-client).

## RT1 Dedicated live processes

Expose `live` as a trusted cluster role. Keep the existing live protocol, the Matrix role and default role selection unchanged. Verify joining and routing through server-core.

## AP2.1 One decision for every way in

The shared error schema reserves `detail.resolution`; the policy resolution requires `rule` and `level`. HTTP, MCP and CLI formatters preserve structured guidance.

- [x] Share the task reach type and schema with AP6 and carry the connector task ID in the delegation.
