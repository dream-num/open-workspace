# Authorization

The one place that answers whether someone may do something to a resource, for every module.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W5, W8, W13, W15, PP1 (parts of a resource), K6 (grants to a service account), WA1 (a person's agent), EN1 (revocation on every way in), EN2 (protection as a policy extension), EN3 (protection in "why can or cannot"), AX2 (what everyone present in a shared place may read), in the [roadmap](../../docs/roadmap.md) |
| Requirements | AUTH-01 to AUTH-13 |
| Read first | [Permissions on files and documents](../../docs/design/permissions.md) |
| Depends on | `platform/server-core`, `modules/organization` |
| Today | BP57 reviews evaluate live roles and supported actions per person across registered resolvers. They distinguish anonymous publication from account access, retain the sources of grants, and evaluate protected parts under their parent. RT1 shares grant and setting reads across ordinary checks, lists and live readers. It evaluates each caller's applicable subjects, policy and agent limits separately. Admission checks access to existing Drive and Office files named by AP1 targets before it checks the app grant. Authorization supplies current Drive containment and verifies the audience of a Calendar event created with named attendees and of a mail whose recipients the call names (`server/audience.ts`): given recipients by address, and the organization by whether each address is an active member's who is not a guest (`MEMBERSHIPS.membersByAddress`, K1). The acts every module declares are recorded, with what is still coarse, in the design. Running (W5). `server/` is the module: the service of `platform/server-core/src/authorization.ts` over a repository of grants and settings (`grants`, `resource_settings` in both databases, migration 10), the organization's floors and whether a file may be shared with all members as configuration, and the event `authorization.access.changed`. Drive registers its files and asks on every way in; the pipeline asks for capabilities that name their resources. The collaboration service asks it on every way in (W8). An organization's administrators manage a resource without a role on it, and lock its settings against its managers (W13). The Drive resolver supplies a W15 access boundary. Drive membership, exclusions, action overrides and ceilings are applied by the same service to catalog, document and editor requests. A file move reads current grants, groups and organization membership inside its write transaction. A grant may name a service account of the organization as it names a member; a service account is only itself as a subject, whatever role its organization lets it hold: no group, no set of people and not "members" (K6, [decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)). `authorization.grant.list` says, for the organization's administrators, what one subject was given by name. PP1: parts of a resource, a narrowing under it that knows no domain (`registerParts`, `createPart`, `decideParts`, `explainPart`, `grantPart`, `unpassedParts`, `boundParts`, `adoptParts`; table `resource_parts`, migration 841): Office keeps its protected ranges, sheets, sections, slides and elements here; only the parent's owner passes every part, `protect` is an action of its own. A call that names a person's Workspace Agent on its actor is decided as the person's, so the agent never holds more than its person does at that moment, then cut to the agent's rule for the resource's app, which Copilot registers (`registerAgentLimits`): off shows it nothing, read only leaves it what changes nothing; an agent that is not its actor's, whose person is not an active member, or that nothing holds to rules is refused, and an agent never administers (WA1, decisions 0032 and 0042). For OAuth items, `grantCovers` checks the requested act, lifetime, caller reach and current resource ancestry through the registered resolver. Identity owns the items. X9: its runbook for an administrator's agent, `skills/admin-protected-files`, is added to the server's skills as it starts. AX2: the module provides the port `AUDIENCES` (`server/audiences.ts`): who is present in a call or a conversation, as the place's module lists them, and for each source whether every one of them may read it, asked of the source's own module once per person, with the kind of reason and never who. Drive, Chat and Knowledge register their readers, RTC and Chat who is present; three settings hold its bounds (`authorization.audienceCandidates`, `.audienceSeconds`, `.audiencePeople`). |

## Owns

- Roles and grants, the settings in effect, policy
- The four questions: one check, many checks, capabilities, explanation
- The registry of resource types, actions and resolvers that modules contribute

Membership duty providers can read and withdraw direct assignments of their own resource kind within a membership change. Batch reach optionally returns direct subjects where the caller has `list_access`, so a management page need not resolve every resource twice. Shared agents use this for explicit maintenance grants ([decision 0125](../../docs/decisions/0125-shared-agent-maintenance.md)).

## Offers to others

- For keyword search (SRC-004 to SRC-006), `indexTokensFor` projects a resource's possible audience and labels. `callerTokensFor` reads current memberships and blocked labels on every search. These tokens discard unlikely candidates. Each source still decides access to its current revision before disclosure.
- `Authorization` under the token `AUTHORIZATION` (`@open-workspace/server-core/authorization`): `check`, `reach` for many at once, `explain`, `access`, `grant`, `revoke`, `setSetting`, `sharedWith`, `forget`, and `register` for a module's resource type; stage 6 of the execution pipeline
- Parts of a resource on the same port (PP1, [design](DESIGN.md#parts-of-a-resource-pp1)): `registerParts`, `createPart`, `changePart`, `partsOf`, `decideParts`, `checkPart`, `explainPart`, `partGrants`, `grantPart`, `revokePart`, `unpassedParts`, `boundParts`, `adoptParts`; the vocabulary in `@open-workspace/core/parts`
- The vocabulary in `@open-workspace/core/access`: roles, actions, the P0 settings, `FileCapabilities`, explanations
- `Audiences` under the token `AUDIENCES` (`@open-workspace/server-core/audiences`): `of` a shared place, `readable` for everyone in it, and `register` and `registerReader` for the modules that own places and kinds of sources ([design](DESIGN.md#audiences-ax2))

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP1, step 1 | Resolve folder and shared-drive coverage against live placement (AGP-022) | implemented on `wp/ap1-grants` |
| AP1, step 4 | Review every module's declared acts against AGP-025's table, correct what was wrong or too coarse, record the table, and check Mail's named recipients against an item's audience | implemented on `wp/ap1-ap2-left`: the table in [DESIGN.md](DESIGN.md#the-acts-each-module-declares-agp-024-agp-025), `server/audience.ts` with `audience.test.ts`, `apps/api/src/module-acts.test.ts` |
| AP2.1 | Check the caller's own resource access before delegation | in progress |
| W5a.1 | Grants on users, groups and members; inheritance along folders; the check (AT-05, AT-07) | done |
| W5a.2 | Capabilities on every file; checks for lists and search (AT-19); every existing route and tool checked | done |
| W5b | Settings with folder ceilings and policy floors; explanation; with `modules/drive` | done |
| W8 | Checks in the collaboration service on reading and on every change | done |
| W13 | The organization's administrators manage a resource without a role on it: see its access, put their value on a setting and lock it, give and take roles (`administer*`, migration 13) | done |
| W15 | Team Drive roles, revocation, creator grants and ceilings (DRV-02, AUTH-01 to AUTH-06) | done |
| K6 | A grant names a service account; a service account is no member; what a subject was given, `grantedTo` and `authorization.grant.list` | done |
| WA1 | A person's agent: its person's access at most, cut to its rules, refused once its person leaves | in progress: `server/service.ts`, `server/service.test.ts`, `apps/api/src/workspace-agent.test.ts` |
| EN2 | Protection as a policy extension (AUTH-12, [decision 0044](../../docs/decisions/0044-protected-files-in-approved-browsers.md)): protected places with their setting (migration 197), `protect` on every way content leaves, its explanation, refusals with "protected: open it in an approved browser", the audit of openings and refusals, and approvers' capabilities scoped to their places (`authorization.protection.*`, `authorization.approval.*`) | in progress: `server/protection.ts` with `protection.test.ts`; EAT-02, EAT-03, EAT-05 and EAT-12 over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/protected-files.test.ts`) |
| EN3 | Protection and approved browsers in "why can or cannot" (ENT-045): the protected places above a file with their setting, and the person's browsers approved for them, waiting or none, registered with `ACCESS_REASONS` | done: `protection.reasons` in `server/protection.ts`; ENT-045 in `apps/api/src/protected-files.test.ts` on SQLite and PostgreSQL |
| AX2 | The audience service behind `AUDIENCES` (AGH-010, AGH-011): everyone present in a shared place checked for each source, when the answer is given; its bounds as settings | done: `server/audiences.ts` with `audiences.test.ts`; HAT-05 to HAT-07 on the port over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/audience-safety.test.ts`); its cost (`apps/api/src/audience-cost.test.ts`) |
| BP18, step D | Trusted partner domains check on external file sharing grants (`grantable` consults `TRUSTED_DOMAINS` before writing a user grant, ADP-040) | done: verified with ADT-08 over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/trusted-domains.test.ts`) and in Chrome (`tests/trusted-domains.spec.ts`) |
| PP1 | Parts of a resource: protected parts of documents decided as a narrowing under their file ([decision 0095](../../docs/decisions/0095-protected-parts-in-the-authorization-service.md)) | built, in review: `server/service.ts`, `server/review.ts`, `server/parts.test.ts`, migration 841 |
| P1 | Links for anyone, expiry, access requests, policy extensions (AUTH-12) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Unknown and unsupported are refusals
- A verdict about an audience says the kind of reason and never who could not read, nor how many
- A person's agent holds at most what its person holds at that moment, never a grant of its own
- Imports no domain: modules register their resource types here
- The public meaning does not change if the engine does

[CA9](../../docs/decisions/0115-space-owned-agents.md) A subject provider may attest one viewer subject for an appointed reader. A service receives no human groups or organization membership.
