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

## W16 group administrators

Organization owners and administrators grant and revoke individual assignments with `organization.group.admin.add` and `.remove`. The delegated administrator lists their groups through `.groups` and reads a roster through `.list`. Group administration does not imply group membership. Suspension and revocation take effect on the next call. The repository contracts run on memory, SQLite and PostgreSQL.

## PE2: the group card

Needs: PE1, W16.

1. The contracts: what a reader may see of a group on `DirectoryCard`, and `Organization.groupMembers` (platform/core)
2. Who sees a group's members, kept per organization (migration 191), set by `organization.organization.update` and on Account settings, told as `organization.organization.changed`
3. `organization.people.get` answers a group's card by that rule; a person's card and `organization.group.members` follow it
4. `GroupCard` in the client core, shown by `PersonName` wherever a group is named

Proves: PAT-11 (`apps/api/src/group-card.test.ts` over HTTP and MCP on SQLite and PostgreSQL; `tests/people.spec.ts` in the browser).

## RT1 Chat member labels

Check names, pictures and active roles in one snapshot for Chat. Compare suspended, departed and erased records with the full display result. Only the full result needs to resolve current department paths.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## FR3 partner invitation destinations

1. Accept the shared destination contract on the existing invitation command. Validate the inviter's access to the document or Chat space. Never share the resource as part of the invitation.
2. Retain the chosen destination on the membership across verified sign-in, explicit acceptance and one-use links. Keep pending previews, mail and public member lists free of the reference. Recheck an active recipient's access before returning it.
3. The account panel and the page for a person without an organization open the authorized destination from the acceptance response in the freshly loaded membership. The signed-in browser case opens the inviter’s shared native document and falls back to the organization home for a private document. A new partner making an account from a link supplies their name, sees their own agent where enabled and can enter the shared document or space. Browser tests cover a document open in both sessions and a Chat space shared after the welcome opens. The native editor shows the inviter to the new partner and the partner to the inviter until they leave.

4. A native document or Chat space confirms the accepted destination after mounting. Organization emits one member-only arrival event for that invitation. The inviter’s agent can obtain its private source reference only while both members can still open it.

- [x] Include the organization’s welcome line and selected, available published skills in the short member welcome (SET-025).

## BP38 — 1–300 seat capacity & employee directory administration (ORG-BP-001, ORG-BP-002)

- [x] Seat capacity settings (`organization.seatLimit`, `organization.seatEnforcement`, `organization.seatWarningPercent`), capabilities (`organization.seats.get`, `organization.seats.update`), events (`organization.seats.changed`, `organization.seats.threshold`), and hard/soft seat enforcement across invitations, admission, CSV import, SCIM, and member reactivation (`ORG-BP-AT-01`).
- [x] Employee directory administration settings, custom directory attributes (`workspace_directory_attributes`, migration 575), per-member hide-from-directory & profile fields (`organization.directory.settings.{get,update}`, `organization.directory.attribute.{list,save,delete}`, `organization.directory.profile.update`), enforcement in `people.ts`, and Admin › Directory › Directory settings UI (`ORG-BP-AT-02`).

## BP57. Access review (review stage)

- [x] Separate collaboration groups, automatic department groups and policy assignments. Verify both interface packs and optional Admin pinning. See `tests/groups-business.spec.ts` and `tests/groups-workspace.spec.ts`.

## BP25. Group identity and collaborative inbox

- [x] GRP-001 to GRP-012, PEO-002 and PEO-009 (discuss and carry out). Use the same membership views and directory cards in Groups and Admin. Store the optional thumbnail with the group on both databases. Exercise assignment, moderation, replies and mobile navigation in the [business](../../tests/groups-business.spec.ts) and [workspace](../../tests/groups-workspace.spec.ts) suites.

## Collaboration groups in Chat spaces

- [x] GRP-001, CHAT-003/004 (discuss and review). [Decision 0120](../../docs/decisions/0120-group-space-membership.md) covers opt-in linking, admission, multiple sources and exclusive sync. The two-store HTTP and MCP scenarios are in [group-spaces.test.ts](../../apps/api/src/group-spaces.test.ts). [groups-business.spec.ts](../../tests/groups-business.spec.ts) covers the two interface packs and direct and group-only accounts.
