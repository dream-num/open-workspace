# Core contracts

What every part shares and nothing more: the models two parts need to talk to each other, each with a runtime schema.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W2, G1, K2, X7, AP8, BP21, in the [roadmap](../../docs/roadmap.md) |
| Requirements | CORE-01, CORE-02, CORE-04, CAP-05, MONO-02, AGF-019, AGP-089, GLB-007, GLB-008, GLB-012, GLB-027, RET-001 to RET-005 |
| Read first | [Architecture, section 5](../../docs/architecture.md#5-core-contracts) |
| Depends on | Nothing |
| Today | AP3 adds the [request contract](src/request.ts): the four kinds of request, their states, a life of their own, deciders and routes, the canonical text an act's fingerprint is made of, what a confirmation shows, the request a refusal carries in `detail.request`, and the `workspace.request.*` capabilities and events. Worker and connector tasks share `TaskReach`. The mention task and credential contracts describe the record Automation supplies and the binding Identity authenticates. A connector's delegation can name its task. AGP-034 defines six refusal resolutions in `errors.ts`. A policy refusal names its rule and level. `platform/core/src/`: what the page and the server say to each other (`api.ts`), the file model and its rules (`files.ts`), the models every module shares: `ResourceRef`, `ExecutionContext`, the error set with optional guidance and retry timing (X7), capability definitions and event definitions with their envelope (`event.ts`); who may do what to a file, its roles, actions, P0 settings and capabilities (`access.ts`, W5); the settings' definitions (`configuration.ts`); the localization contracts with the interface languages (`localization.ts`); the live channel's messages, the protocol on which clients receive events (`live.ts`, K2); outside subscriptions, their deliveries, the cursor's page and callbacks, with their capabilities and events (`subscription.ts`, X1), the events that tell of a task's end (`task.ts`), and the call, join-grant and artifact contracts (`call.ts`, `call-artifacts.ts`). The voice contract in `./voice` defines PCM frames, one-use session tickets, transcript events and the OpenAPI schemas for streaming and whole recordings. Capabilities may declare discovery toolsets. Error guidance identifies named capabilities for the HTTP, CLI and MCP adapters. K3 adds the [notification and mobile push contract](src/notification.ts). KG2 adds the [ontology of the organization's knowledge](src/ontology.ts): the core's types and relations, the declaration a module puts in its manifest and its check, and in `knowledge.ts` the graph's entities, relations and capabilities. K6 adds the principal and actor kind `service` and the [service account contract](src/service-account.ts): its capabilities and events, and what the consent page is told ([decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)). K8 adds the [sign-in service's contract](src/sign-in-service.ts): the routes of OpenID Connect discovery, the published keys, the user's details and signing out, the details a sign-in app may receive, `identity.ssoapp.*` and `identity.signingkey.*` with their events, and `signIn`, `granted` and `reauthenticate` on what the consent page is told. PE1 adds the [mention](src/mention.ts) (`MentionRef`, `MentionCreated` and the declaration of `<module>.mention.created`) and the [directory's contracts](src/people.ts) (`DirectoryEntry`, `DirectoryCard` and `organization.people.search`, `.get`, `.update`), with a member's optional `reading`. BR1 adds the [recipient contract](src/recipient.ts): a target on a chat platform shown by names with what it can do, a recipient of the shared picker with its section, a forwarding rule, and `chat.recipient.search`. AP8 adds the [outside chat platform contract](src/chat-platform.ts) for verifying deliveries, reading platform speaker statements and building credential-free requests; AP10 adds to it the id of a signature that covers only its time, the platform organization a delivery names outside it, the header a bearer goes in, identification with the credentials that are no secret, and `ownConversation`, for a conversation that is the speaker's own by how the platform addresses it. The [installation contract](src/chat-platform-installations.ts) defines the administrator capabilities and the events for installation changes and received mentions. The `./grant` contract defines resource items, RFC 9396 authorization details and grant durations. The consent view carries each item's permitted durations, default choice and visible resource name when available. Every capability declares a nonempty list of acts and resource kinds from the shared vocabulary. Each act can name an input property that selects it whenever supplied with a value other than `false`. MA2 adds [`ogg-opus.ts`](src/ogg-opus.ts): Opus packets written into Ogg pages and read back without decoding, each packet checked as it is put together and the reading stopped at the first that is wrong or past the duration its caller takes, so that a call's live utterance is sent to a speech model as a file and checked by the models module. |

## Owns

- Ids, `ResourceRef`, `ExecutionContext`
- `CapabilityDefinition`, `EventEnvelope`, the configuration and admin contribution models
- The standard errors and the shared result shapes: cursor paging, conditional write, task handle

## Offers to others

- Types with JSON Schemas, and a contract test kit other parts run against their implementations

An act's optional `target` names the string input property holding its resource id. An act that creates inside a container targets the parent, and an act on the collection omits `target` and needs a grant on the resource kind. `capabilityActTargets` returns each selected act and resource kind with the id when the input supplies a nonempty string.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AX1, AX2, MA1 to MA3, CA1 (contracts) | The contracts of [the agent as a call participant](../../docs/design/agent-host.md) (AGH-001 to AGH-005, AGH-010 to AGH-013, AGH-100 to AGH-125, AGH-200 to AGH-204, AGH-300 to AGH-305): an agent delegation bound to one place, one role and the place's own run, with its free, ask and never lists, the acts a role is offered with where each starts and its most, and who may call the appointment's own capabilities (`agent-delegation.ts`); the audience of a shared place and its verdicts (`audience.ts`); the participant kind `agent`, the output-only endpoint kind `agent` and who hears the room, on a call's view (`call.ts`); captions, the kept live transcript's source, the agent's state, live messages, the bounds and the latency record, the acts of the roles in a call, and the capabilities and events of `meet.agent.*`, `meet.listening.set` and `meet.captions.*` (`call-agent.ts`); the call voice service's protocol with its signed and fenced stream, its frames and the media entry (`call-voice-service.ts`); and the space agent with its modes, duties, sources, its role's acts and `chat.agent.*` (`space-agent.ts`) | declared with schemas and tests; no module registers them yet |
| AP4 | The shape of an agent's activity for My agents: an agent as its person lists it, a task, its steps, the grant each ran under and its undo (`agent-activity.ts`); `ExecutionContext.operationId`; the resource kinds `identity.agent` and `identity.activity` (AGP-040 to AGP-044) | done |
| AP8.2 | Installation views, administrator operations and hand-over event schemas | implemented |
| AP1, step 1 | Publish grant item and request schemas, duration calculation and optional lists of capability acts (AGP-020, AGP-023, AGP-024, AGP-032) | implemented on `wp/ap1-grants` |
| AP1, step 2 | Describe the items, visible names and duration choices the consent page receives (AGP-023, AGP-032) | implemented on `wp/ap1-grants-acts` |
| AP1, step 3 | Require a grant declaration on every capability and publish the shared act and resource vocabulary (AGP-024, AGP-025) | implemented on `wp/ap1-grants-acts` |
| AP2.1 | Publish the six resolutions and validate the policy fields | done |
| AP3 | Publish requests: kinds, states, expiry, deciders and routes, the fingerprint of an act, `detail.request` in refusals, the capabilities and events of the request service; `exceptedRule` in a task's reach (AGP-030 to AGP-034) | implemented on `wp/ap3-requests-confirmations`: `src/request.test.ts` |
| W1 | Becomes a package. What is specific to Drive leaves for `modules/drive/contracts` | done as a package. The file model stays here ([decision 0011](../../docs/decisions/0011-file-model-is-the-platforms.md)); Drive's own routes move when its contracts package is made |
| K3 | The contract of notifications and the push payload (`notification.ts`), published with the other client protocols ([decision 0049](../../docs/decisions/0052-notifications-rendered-per-reader.md)) | done |
| W2 | The models above with schemas; the error set; the contract test kit. Proves AT-27, AT-37 together with `platform/server-core` | done in part: `ResourceRef`, `ExecutionContext`, the error set and capability definitions, whose inputs and outputs are JSON Schema. The event definitions and their envelope, and the configuration models, are types; schemas for the models themselves, the admin models and a shared contract kit are not built; the first contract test lives with the files repository |
| Later | Versioning rules and the SDK for repositories outside this one (MONO-02) | planned |
| G1 | `LocaleTag`, `TimeZoneId`, `LocalizationPreferences`, `LocalizationContext` and the five time types with schemas; the context in `ExecutionContext` (GAT-04, GAT-13) | done. The context is optional in `ExecutionContext` until G2 resolves it |
| K2 | The live channel's messages, their schemas and the reading of a client's message (`live.ts`), published with the other client protocols ([decision 0013](../../docs/decisions/0013-clients.md)) | done |
| X7.1 | The standard error body, its JSON Schema and the adapter projection (AGF-019) | implemented in `src/errors.ts`, with compatibility tests in `src/errors.test.ts` |
| AP8.1 | Installation-scoped chat deliveries, speaker teams, ignored delivery codes and caller-resolved task state text (AGP-089) | done for the interface and its Slack implementation |
| V1 | Versioned speech sessions, frames and transcription routes | done. The shared contract is implemented |
| BR1 | Chat targets, recipients and forwarding rules with their schemas, and `chat.recipient.search` (`recipient.ts`; BRG-002, BRG-003, BRG-011, BRG-030 to BRG-033) | in review: `src/recipient.test.ts` |
| KG2 | The core ontology mapped to schema.org, `KnowledgeDeclaration` with `declarationProblems`, and the contracts of `knowledge.entity.*`, `knowledge.ontology.describe` and `knowledge.answer` ([decision 0031](../../docs/decisions/0031-knowledge.md)) | done |
| BP21 | Retention rules, legal holds, `RetentionCheckInput`/`RetentionDecision`, `admin.retention.*` capabilities and events (`src/retention.ts`; RET-001 to RET-005) | done: `src/retention.test.ts` |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No database, no HTTP framework, no browser, no type of a domain
- A contract changes by addition. Changing a field is a package of work for both sides
- Every model has a schema, not only a TypeScript type
