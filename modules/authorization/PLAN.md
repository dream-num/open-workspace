# Authorization: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W5a.1: Grants and the check

Needs: W4.

1. The tables; grant, change, revoke; inheritance
2. `check` in the pipeline's authorization stage, for capabilities that name their resources; the two scopes stay for what a token may do at all

Proves: AT-05, AT-07.

Can run beside: W5b's interface work on mock data.

## W5a.2: Lists and capabilities

Needs: W5a.1.

1. `checkMany`; lists and search filtered before paging
2. Capabilities attached to every file a client receives

Proves: AT-19.

## W5b: Settings and explanation

Needs: W5a.2.

1. Setting definitions, values, folder ceilings, policy floors, locks
2. `explain`

Proves: With `modules/drive`.

Can run beside: W5c.

## W8: In collaboration

Needs: W8 of `modules/office`.

1. The check behind the collaboration service's read and commit steps

Proves: AT-08.

## W15: Team Drive authorization

Needs: W5 and W13.

1. Resolve the Team Drive's membership and policy with the file's placement.
2. Combine Drive roles and ceilings with file and folder settings, honoring explicit member removal.
3. Make creator management a default that a manager can change or revoke, and expose the result to Office through the existing permission checks.
4. Recheck the source and destination of a move or placement-changing restore in the file transaction, with the same write ordering for changes to grants, groups and organization membership.

Proves: DRV-02 and AUTH-01 to AUTH-06.

## K6: Grants to a service account

Needs: W5, and K6 of `modules/identity`.

1. A grant may name a service account of the organization; a caller of the kind `service` is only itself as a subject
2. `grantsOf` in the repository and both databases; `grantedTo` on the port; the capability `authorization.grant.list` for administrators

Proves: AGT-25 and AGT-26 with `modules/identity`.

## WA1: A person's agent

Needs: W5, WA1 of `modules/identity`.

1. `registerAgentLimits` on the port; the agent's standing checked once per call; its person's answers cut to its app rule; no administration. Done: `server/service.ts`.

Proves: WAT-09 and WAT-24 with `modules/copilot` (`server/service.test.ts`, `apps/api/src/workspace-agent.test.ts`).

## AP1: Grants bound to acts and resources

- [x] Resolve folder and shared-drive coverage against live placement (AGP-022).
- [x] Step 4. Review each module's declared acts against AGP-025, correct them in the modules, record the table in the design, and bind Mail's named recipients to an item's audience.

## AX2: What everyone present may read

Needs: W5, and the contracts of `platform/core/src/audience.ts` and `platform/server-core/src/audiences.ts`.

- [x] The service behind `AUDIENCES`: `of`, `readable`, the registries of places and readers, the revision made from the people, reuse, the bounds as settings (`server/audiences.ts`).
- [x] `readableAmong` on the service: for one person, where each resource of a type sits and which they may read, in one resolve and one load.
- [x] The readers of Drive, Chat and Knowledge and the sources of RTC and Chat, each in its own module's `server/audience.ts`.

Proves: HAT-05 to HAT-07 on the port (`server/audiences.test.ts`, `apps/api/src/audience-safety.test.ts`). MA3, MA6, CA2 and CA5 prove them end to end.

## PP1: Parts of a resource

Needs: W5, W8. Decision 0095 with the owner's decisions of 2026-12-11 and 2026-12-12.

- [x] Contracts first, by addition: `protect` as an action of its own with `canProtect`, the `part` limit of an explanation, the vocabulary of parts (`platform/core/src/parts.ts`) and the port's optional methods (`platform/server-core/src/authorization.ts`).
- [x] Storage: `resource_parts` on both databases (migration 841), the repository's part methods with their contract on memory, SQLite and PostgreSQL; grants on parts in `grants`.
- [x] The access review names each part and the resource it is inside (`server/review.ts`).
- [x] The layer in `server/service.ts`: register a kind under a parent type, make and change a part, decide many, explain, name and unname subjects, what a copy would not pass, which parts the content holds, adopting parts of content new to a resource, forgetting them with the parent; a part is its maker's while their role changes the parent. Events: `authorization.part.changed`, and `authorization.access.changed` for grants.

Proves: `server/parts.test.ts`; the service's own tests unchanged; PP1's scenarios over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/protected-parts.test.ts`, `protected-parts-changes.test.ts`, `protected-parts-ways.test.ts`, `protected-parts-makers.test.ts`).

## RT1 Live readers

Verify inherited grants through ordinary file checks and a list that contains duplicates. Change a reader's group membership while leaving the grants unchanged. Require the next check to deny access. Apply the same rules to live decisions under [0113](../../docs/decisions/0113-shared-authorization-inputs.md).

Exercise the [two-pool checks](../../platform/database/src/postgres/cluster-database.test.ts) for newly granted access, removal, setting changes, mutated return values and workspace isolation. Recheck an audience after suspending a member without notifying the reader process.

Exercise immediate decisions and delayed subject lookups in one call. Compare the ordered answers with the existing reader interface and repeat after revocation.

Compare batch placements with individual resolution after removal. Count one settings and grants read per batch. Refuse cross-organization readers and keep failures independent. Exercise ordinary resolvers through their existing check.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP2.1 One decision for every way in

The bindings in `server/service.ts` identify the resources checked inline by Drive, Office and Organization. The registry can then use the existing access decision and the live folder coverage check.

The [containment table](../../platform/server-core/DESIGN.md#grant-containment) records which kinds inherit grants from containers.

- [x] Check access to named Drive parents and to files named by Drive and Office acts before checking app grants.
- [x] Use current parents for container grants and the module's own access checks for flat resources.
- [x] Check explicit Calendar attendees against named or organization audiences. AP3 owns the remaining act-specific recipient checks.

- [x] [CA9](../../docs/decisions/0115-space-owned-agents.md) A subject provider may attest one viewer subject for an appointed reader. A service receives no human groups or organization membership.

## BP57. Access review (review stage)

- [x] Resolve person and resource reviews with the active reader, including inherited roles, protected parts, supported operations and separate public links. See `tests/groups-business.spec.ts` and `tests/groups-workspace.spec.ts`.
