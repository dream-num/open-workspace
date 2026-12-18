# Organization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

The models are in `platform/core/src/organization.ts`: `WorkspaceRole`, `WorkspaceSummary`, `Organization`, `Member`, `Invitation`, `OrganizationDomain`, `Group`, `GroupMember`, `JoinPolicy`. The port the accounts module asks is in `platform/server-core/src/memberships.ts`:

```ts
interface Memberships {
  of(userId: string): Promise<WorkspaceSummary[]>;                 // active memberships, in the order they joined
  roles?(workspace: string, userIds: string[]): Promise<Map<string, WorkspaceRole>>; // active roles for a roster
  memberLabels?(workspace: string, userIds: string[]): Promise<{ displays: Map<string, MemberDisplayInfo>; roles: Map<string, WorkspaceRole> }>;
  admit(person: { user: User; emailVerified: boolean; administrator?: boolean }, now: number): Promise<void>;
  invitations(person, now): Promise<PendingInvitation[]>;
  answer(person, invitation: string, accept: boolean, now): Promise<WorkspaceSummary | undefined>;
  local(): Promise<WorkspaceSummary>;                               // the first organization, for a deployment without accounts
}
```

The store is `OrganizationRepository` (`server/repository.ts`), answered by both databases and by `server/memory.ts`, all held to `server/testing.ts`.

## Partner invitations on the first day (FR3)

[SET-022 and SUT-08](../../docs/requirements-first-run.md#23-the-first-day) require a partner who joins to arrive at the document or Chat space the inviter chose. The invitation command accepts an address, role, optional one-use link and destination. SQLite and PostgreSQL carry that reference from the invitation to the new membership in its admission transaction.

- A caller can supply `destination` on `organization.invitation.create`. It names an opaque id and the resource type `drive.file` or `chat.conversation`. The invitation's organization supplies the workspace. The document or space must exist there, be the requested kind and be available to the inviter. The destination carries no title, external URL, access grant or join token.
- The inviter explicitly chooses what to share. Drive sharing or Chat membership uses the owning module's usual permissions. The invitation alone changes membership of the organization. Direct messages and group conversations cannot serve as a space.
- On acceptance, the recipient's session enters the joined organization. Only after the new member can read the destination may the first-run page receive the reference. If it is absent, inaccessible, removed or its module is disabled, joining still succeeds and opens the organization. Invitations shown before acceptance omit the reference. The one-use link still points to the ordinary join page.
- Signing in with a verified address, accepting while signed in and consuming a join link all retain the destination. The signed-in acceptance response reopens the resource as the new member before returning its reference. The destination must survive removal of the pending invitation until the short first run can use it. Multiple invitations must keep their destinations in their respective organizations. The SQLite and PostgreSQL tests must exercise all three paths, and SUT-08 must open the invited document in the browser. The welcome mail and the first proactive proposal are separate FR3 steps.
- For a new account made from a one-use invitation link, the completed account step identifies only the organization just joined. The client removes the token from its address and opens a reloadable short welcome bound to that organization. The first administrator continues through the installation flow.
- The short welcome reads `organization.invitation.arrival` as its signed-in member. This read takes no input and checks the active membership and the destination through the owning module. Opening a shared document or space checks again. A withdrawn grant, missing app or private resource leaves the member at the organization home. No invitation, destination or permission is copied to browser storage.
- After the editor mounts or the authorized Chat space loads, it calls `organization.invitation.enter` with that destination. The server matches it to the current membership and rechecks access. Leaving the welcome before loading a destination records no arrival. A single outbox event for the accepted invitation carries only its member as the subject. The private membership remembers the inviter, accepted invitation identity and resource. Copilot can resolve them only while both members are active and can still enter that same resource. A subsequent invitation or a removed membership cannot replay the old arrival.
- The short welcome displays the current organization's optional line as text. Its administrators choose organization-published skills for this introduction using the live settings `organization.welcomeLine` and `organization.welcomeSkills`. The current member's `organization.welcome.get` returns the line and the names and descriptions of selected organization skills that are still available to them. Selecting a skill for this list does not activate it or grant the reader access. The caller cannot ask for someone else's welcome. With no model the line and directory links remain usable. If Copilot is disabled for the member, the answer contains no skills.



## Data

In the workspace database, in both of its forms ([platform/database](../../platform/database/README.md), steps 5 to 7):

- `workspaces` (id, name, join policy, who sees a group's members (migration 191, PE2), made when and by whom); the first, `default`, made by the step itself
- `memberships` (organization, user, role, state, how they joined, when)
- `invitations` (one per organization and address, with its role and expiry, and the SHA-256 of its link's token when it has one: migration 175, K7)
- `workspace_domains` (one organization per domain, its verification token, when it was verified)
- `workspace_groups`, `workspace_group_members` (people and groups in groups)
- `files` and `file_contents` carry their organization, the content bound to its file's organization by constraint; `sessions` remember the organization their person chose; `users` whether their address was verified at the last sign-in

## How it works

- Signing in says who someone is; whether they are a member is looked up here afterwards, each time they sign in (ID-03). An invitation admits the address it names once its person signs in with it verified; a verified domain admits where the organization's policy allows domains; an organization open to everyone admits everyone the deployment lets sign in. An address alone, unverified, admits nobody (ID-02).
- The first organization holds what the deployment had and is open to everyone; organizations made later only invite until they verify a domain. Only the deployment's administrators open an organization to everyone ([decision 0020](../../docs/decisions/0020-organizations.md)).
- Owners alone make or change owners; the last active owner stays one. Admins administer members, invitations, domains, groups and the organization's settings. Guests see nothing of the directory.
- A membership is its own: suspending someone in one organization takes it out of their list there at once and leaves their other organizations as they are (AT-04). Every request looks the membership up again, so a suspension or removal holds from the next request.
- Groups are flat and may contain groups; a group never comes to hold itself. `groupsOf` gives every group above a person, for authorization (W5).

## The directory (PE1)

`organization.people.search`, `.get` and `.update` (definitions in `platform/core/src/people.ts`, implementation in `server/people.ts`) are the directory every app finds people in ([decision 0030](../../docs/decisions/0030-people-and-mentions.md)). Who may find whom is decided on every call, from the caller's context, never from the input:

1. The organization is the caller's own (`context.workspace`, set from their session or token after their membership was looked up). No input names an organization, so nobody finds anyone of another one, nor learns that an id exists there.
2. A member (owner, admin, member) finds the active members and guests, the groups, and the members' agents. Suspended and removed members are found by nobody.
3. A guest, and a service account (a guest's standing unless administration was given to it and opened), finds only the people of the places it shares, and itself: no group, no agent. The places are other modules': Chat, Drive and to-dos register `SharedPlaces` with `DIRECTORY` (`platform/server-core/src/directory.ts`) while they start, as resolvers do with authorization; the organization cannot ask the authorization service itself, which depends on it. With no module registered a guest finds only themselves; a module that fails is left out and logged.
4. `among` (the people of the place) and `recent` only order the answer, after the rule has cut it.
5. `get` leaves out every id the caller may not find, so someone hidden and someone who does not exist get the same answer. A guest's card shows no groups.

Matching (PEO-003, G5): from the start of the name and of each word of it, of the reading and, as aliases, the reading in one piece and its initials, and of the address before the @ (the whole address once an @ is typed), each folded by the language it is written in through `platform/intl/src/search.ts`. People rank in the place, then recent, then the directory; within each a name before a reading before an address, then by the reader's language's order. A membership is found from the moment it exists, signed in or not (PAT-10).

Directory and address-book searches apply the same group discovery rule before ranking. Members of a hidden group and administrators can find it. Its membership list has a separate visibility rule. The address book retains its department filter, while name lookup follows the organization policy for finding colleagues.

SQLite and PostgreSQL narrow candidates by a plain search term or a batch of addresses. They retain complex Unicode spellings and possible reading aliases. The server applies the caller's policy and the language-aware matcher to those candidates before taking a page. The client cancels superseded requests and scopes answers to the session and query. An unavailable optional Contacts module can fall back to directory search. An authorization refusal cannot.

Readings are data, not derived: a member gives their own and an administrator anyone's (`memberships.reading`, migration 177), published as `organization.member.changed` with `reading`. A dictionary (pinyin of Han characters, readings of kanji) would add readings nobody typed, polyphonic characters ranked by likelihood, and syllable initials of a reading written without spaces; it is a dependency G5 left open, so it is not added here.

The card's time zone is the person's effective one from `LOCALIZATION`. Free and busy wait for a port of the calendar (PEO-051), and the card says so.

## The group card (PE2)

A group's card is `organization.people.get` for the group's id (PEO-009; the client core draws it as `GroupCard`). Everyone who finds the group, that is every member but a guest, sees its name, address, description and how many members it has directly, and whether they administer it: the organization's administrators do, and those given the group (W16), whose card then links to its page in Admin. The card changes nothing.

Who sees the members is the organization's choice, `Organization.groupMembers`, kept on `workspaces` like who may join, changed by `organization.organization.update` and on Account settings, and told as `organization.organization.changed`:

- `organization` (the default, and how every organization was before): everyone who finds the group sees its members.
- `members`: only the people in the group, directly or through a group it holds; and always the organization's administrators and the group's own.

A reader who may see them gets the active members the directory lets them find, people first, then each held group with its own members under it, at most `GROUP_CARD_MEMBERS` (50) entries in all with `membersMore` beyond, and the administrators given the group. A reader who may not sees no names at all, administrators included, as PAT-11 asks ("the count and no names"). The rule is asked for each group by itself, the held ones too, so a reader in Sales but not in East sees East's members on Sales' card, since they are Sales' members, but not on East's own card. The same rule leaves a group off a person's card for whoever may not see its members, and refuses `organization.group.members` to them, so that no other way tells who is in it.

### Group pictures

`organization.group.create` and `organization.group.settings.update` accept an optional `avatarPng` field. It holds a 96 × 96 PNG encoded as base64, with a maximum of 65,536 characters. Omit the field to leave the image unchanged or send `null` on update to remove it. Updates require the same authority as the other profile fields and report `avatar` in the settings change event. The image stays out of the event.

Migration 866 adds a nullable `avatar_png` column on SQLite and PostgreSQL. Existing groups start without an image. A single group profile returns the saved thumbnail as a `picture` data URL, including when the directory is disabled. Browse leaves it out. The directory loads pictures in batches for the results it can show. The default collage is computed from the people already on the reader's group card. It stores no copies of member pictures.

## Trusted partner domains (BP18)

An organization can restrict external collaboration to an allowlist of trusted partner domains (`organization.trustedDomainsOnly`, off by default, ADP-040).

- **Storage.** `workspace_trusted_domains` (migration 345, primary key `(workspace_id, domain)`) stores each normalized external domain, optional note, creator and timestamp on both SQLite and PostgreSQL, included in `workspaceTables` for organization moves (`db:move`).
- **Capabilities and event (`server/trusted-domains.ts`).** `organization.trusteddomain.list`, `.add` and `.remove` are administrative capabilities (HTTP/CLI, MCP when `workspace.mcpAdministration` is enabled; `.remove` is destructive so apps confirm with their administrator). Adding or removing publishes `organization.trusteddomain.changed`.
- **Port (`TRUSTED_DOMAINS`, `platform/server-core/src/trusted-domains.ts`).** Exposes `checkAddress`, `checkAddresses` and `checkUser` for `"share"`, `"invite"` and `"message"` contexts. When `organization.trustedDomainsOnly` is enabled (failing closed on policy or database read errors), internal active non-guest members and addresses at the organization's own verified domains or listed partner domains are allowed; any other external address is refused with the domain and reason.
- **Enforcement surfaces.** Checked in guest invitation creation and redemption (`modules/organization`), external file sharing grants (`modules/authorization`), shared drive guest additions (`modules/drive`), external Chat DMs and spaces (`modules/chat`), and outgoing Mail delivery (`modules/mail`). Existing grants and memberships remain intact until revoked; removing a domain takes effect on new actions immediately.

## Departments (BP51)

An organization may structure its members into a rooted tree of departments inside one workspace ([decision 0074](../../docs/decisions/0074-departments.md); `DEP-001` to `DEP-030`). Flat organizations that create no departments require no switch and behave identically to before.

- **Core contracts (`platform/core/src/departments.ts`).** Declares runtime JSON schemas, TypeScript models and pure path helpers for `Department`, `DepartmentMember`, `DepartmentHead`, `MemberProfileFields` (`title`, `managerId`, `employeeId`, `costCenter`), `DepartmentAudience` (`departmentId`, `includeDescendants` defaulting to `true`), `DepartmentPath` (`/Sales/East` formatting, parsing and validation), setting keys (`organization.departmentDepthLimit`), capabilities and events.
- **Storage (migration `470`, both SQLite and PostgreSQL).**
  - `workspace_departments` (`id`, `workspace_id`, `parent_id`, `name`, `code`, `sort_order`, `path`, `state`, `created_at`, `updated_at`, `version`) with indexed ancestor-id `path` (`/rootId/childId/nodeId`) so ancestor and subtree queries run as single indexed lookups, and partial unique indexes enforcing active sibling name uniqueness and per-workspace `code` uniqueness when set.
  - `workspace_department_members` (`workspace_id`, `department_id`, `member_id`, `is_primary`, `added_at`) with a partial unique index guaranteeing at most one primary department per member in a workspace.
  - `workspace_department_heads` (`workspace_id`, `department_id`, `member_id`, `sort_order`) storing ordered business-role department heads (separate from IT administrators).
  - Profile columns added to `memberships`: `title`, `manager_id`, `employee_id`, `cost_center`.
- **Transactional invariants (`OrganizationRepository` + `modules/organization/server/departments.ts`).**
  - Sibling name uniqueness among active departments under the same parent (case-insensitive, trimmed) and optional `code` uniqueness per workspace.
  - Depth bounded by `organization.departmentDepthLimit` (default `15`, Feishu's limit) checked on create and move across the full height of the moved subtree.
  - Cycle refusal when moving a department under itself or any descendant; moving atomically rewrites `path` and increments `version` for the moved department and its entire subtree.
  - Archiving refused while the department has any assigned members or active sub-departments; permanent deletion is not offered.
  - Exactly one primary department per member whenever the member holds any department assignments (`organization.member.departments.set`), plus zero or more distinct secondary departments.
  - `organization.member.profile.update` validates `managerId` belongs to the same organization and refuses self-assignment or transitive reporting cycles; removing a member clears `manager_id` on their direct reports so they show no manager.
- **Capabilities and events (`modules/organization/server/departments.ts`).**
  - Directory queries (HTTP, MCP, CLI, flows, non-guest members): `organization.department.list`, `organization.department.get`, `organization.department.members` (`includeDescendants` defaults to `true`).
  - Administrative commands (HTTP, CLI, and MCP when `workspace.mcpAdministration` is enabled): `organization.department.create`, `organization.department.update`, `organization.department.move`, `organization.department.archive`, `organization.member.departments.set`, `organization.member.profile.update`.
  - Declared events: `organization.department.created`, `organization.department.changed`, `organization.department.moved`, `organization.department.archived`, and `organization.member.changed` extended with `primaryDepartmentId`, `secondaryDepartmentIds`, `managerId` and `title`.
- **Admin interface (`modules/organization/client/Departments.tsx`).** Replaces the `organization.units` placeholder in Admin › Directory › Departments with a searchable tree view, department detail panel (path, code, heads, members with primary/secondary management, member title/manager editor), and dialogs to add departments/sub-departments, rename/edit, move (re-parent) and archive.
- **Step B & Step C (migrations `475`, `476`, `480`).**
  - Department configuration layer, ordered IT group exceptions (`config_exception_orders`), safety floors, IT-locked groups, removal of W16 group administrators, delegated department administrators (`workspace_admin_scopes`), and directory visibility (`organization.directoryVisibility`, `organization.directory.export`).
  - Automatic read-only department groups (`workspace_groups.kind = 'department'`, `department_id`, `include_descendants`, migration `480`): every active department maintains `"<Name> and below"` (`includeDescendants: true`) and `"<Name> (direct only)"` (`includeDescendants: false`) groups synced atomically inside every department and membership write, usable wherever groups work (Drive, Calendar, Mail, mentions) and filtered by `directoryVisibility`.
  - Optional department Chat spaces (`workspace_departments.chat_space_id`, `chat_space_include_descendants`, migration `480`; `organization.department.space.set`): enabled per department and kept in sync through the `DEPARTMENT_CHAT_SPACES` port in `platform/server-core/src/chat-posts.ts` (zero cross-module import of `modules/chat`), respecting all organization `chat.*` policies.
  - Org chart & enhanced person card (`organization.orgchart.get`, `organization.people.get`, `PersonCard`, `OrgChart.tsx`): returns reporting chain up to root, peers, expandable direct reports, primary/secondary departments and department heads under `organization.directoryVisibility` and cross-org isolation.
  - CSV dry-run import (`organization.department.import.csv`) and SCIM 2.0 enterprise mapping (`mapScimDepartmentPath`, `mapScimEnterpriseUser`, `MEMBERSHIPS.applyScimEnterpriseUser`): guards against oversized CSVs and spreadsheet formula injection, previews exact creates/updates/moves/warnings/errors with zero writes on `dryRun: true`, applies atomically and idempotently on `dryRun: false` within delegated scopes, and maps SCIM 2.0 `urn:ietf:params:scim:schemas:extension:enterprise:2.0:User` fields into the department tree and member profile.

## Open

- **A dictionary for readings.** Readings are given by hand today. Whether to add a dictionary (and which, under decision 0019) is the owner's choice; it would fill readings and initials for names nobody gave one.
- **The 200 ms at 50,000 members (PEO-050).** The candidate filter reduces transfer and matching work for selective queries. Broad terms can still match much of the organization. Measuring end-to-end latency and indexing folded search terms remain open.
- **Readings of groups.** Groups are found by name and address only.
- **Telling the author before sending (PEO-005, PAT-04).** The module that keeps the text asks the authorization service whether each person named can read the place, and publishes `readable` in `MentionCreated`; the organization cannot, as said above. A shared helper in server-core for it is not built.
- **A former member in an old mention** reads as an unknown person, since nobody finds them.
- **Who sees a group's members, by default and per group.** The default is `organization`, which keeps what PE1 showed; Google Groups sets "Who can view members" per group, with the organization's default under Directory settings. Whether `members` should be the default, and whether a group may set its own, is the owner's choice; a per-group setting would be a column of `workspace_groups` answered by the same `groupSight`.
- **The card's member limit.** 50 entries is the directory's own page size (`SEARCH_LIMIT`), not a measured Google value; Google's group hover card was not read.

## Interface

The pages are Admin pages of `client/` (`@open-workspace/organization-client`): Directory › Users and Groups, Account › Account settings, Admin roles and Domains, and for the deployment's administrators Account › Organizations. They follow the Google Admin console's pages of those names ([docs/ui/admin.md](../../docs/ui/admin.md)) and call the capabilities above, which decide whatever the page shows. The page's frame has the rest: the account menu names the organization one works in, switches to another and answers invitations; someone signed in to no organization sees a page saying so, with their invitations (`platform/client-core`, [docs/ui/sign-in.md](../../docs/ui/sign-in.md)).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).
