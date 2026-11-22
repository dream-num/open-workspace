# Organization: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W4.1: Workspace everywhere

Needs: W3, D1.

1. A workspace id on every existing table, with the migration for both databases
2. The execution context carries the workspace; every query is scoped by it

Proves: AT-23.

## W4.2: Members

Needs: W4.1.

1. Create an organization with its first administrator: the deployment's administrator, named from the command line, makes organizations in Admin and invites their first owners ([decision 0020](../../docs/decisions/0020-organizations.md))
2. Invite, accept, suspend, remove; guests; verified domains and who joins by them
3. The pages: Admin's Users, Account settings, Admin roles, Domains and Organizations; the account menu's organizations and invitations; the page for someone in no organization

Proves: AT-01, AT-03, AT-04, AT-23 (`tests/organizations.spec.ts`).

Can run beside: W5a contracts.

## W4.3: Groups

Needs: W4.2.

1. Groups and membership of groups; `groupsOf` for authorization
2. Admin's Groups page

## W16: Group administrators

Needs: W4.3, W6. Done ([decision 0047](../../docs/decisions/0047-group-settings-are-limits.md)).

1. The store of group administrators (migration 50) and the capabilities that give and take the role, with their events
2. The memberships port answers which groups someone administers; a session carries them
3. Groups as a layer of the configuration service, the strictest of a person's groups, with the explanation (`platform/server-core`)
4. Admin's settings for a group, and the Groups page's administrators and settings (`modules/admin`)

Proves: WAT-25 (`apps/api/src/group-administrators.test.ts`, `tests/group-administrators.spec.ts`).

## PE1: The directory

Needs: W4, W5. Done for members, groups and guests ([decision 0048](../../docs/decisions/0048-directory-reads-access-as-nobody.md)).

1. `organization.people.search` and `get`, with who may find whom, readings, ranking and the card's data
2. Whom people worked with lately (migration 51), from mentions and shares
3. The pages pick people with the client core's picker and show their cards

Proves: PAT-02, PAT-08, PAT-09 (`apps/api/src/people.test.ts`, `server/people.test.ts`); PAT-01 and PAT-03 through the capability and the Admin pages until Chat and to-dos exist.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
