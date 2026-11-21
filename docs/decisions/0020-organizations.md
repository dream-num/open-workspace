# 0020 Organizations: several per deployment, made by its administrators

Date: 2026-11-21. Status: accepted.

## Context

Until now a deployment was one organization without the word: every row belonged to a user, and the execution context named a workspace that was always `default`. The requirements ask that accounts and memberships are separate (ID-01), that administrators keep membership, with organizations, a first administrator, invitations, removal, suspension and guests (ID-02), that signing in and membership are separate (ID-03, AT-03), that a suspension in one organization leaves the others alone (ID-06, AT-04), and that nothing is read across organizations (AT-23). The organization part's design had assumed one organization per installation.

On 2026-11-21 the owner of the project asked for the complete kernel and answered that a deployment holds several organizations, made by the deployment's administrators.

## Decision

1. **Several organizations per deployment, made by its administrators.** An organization is the workspace every file, setting, task and event belongs to; the code and the database call it a workspace, the interface an organization. A deployment's administrators (the `admin` scope) make them, and become the first owner of each one they make. A workspace without accounts has one organization, its first.
2. **The first organization keeps what the deployment had.** Every file moves into it, every account becomes its member and the deployment's administrators its owners. It lets in everyone the deployment lets sign in, as the deployment did before, until its administrators change that. While it has no owner, a deployment administrator who signs in becomes one; signing in first makes nobody an owner.
3. **Who joins, and how.** Signing in says who someone is and makes nobody a member (ID-03). A person joins by an invitation to an address their sign-in provider verified, by a domain the organization holds and has verified when its join policy allows domains, or by an organization's policy that lets in everyone the deployment lets sign in. Only the deployment's administrators open an organization that way. A domain is verified by a DNS TXT record, or by a deployment administrator's word; one domain belongs to one organization.
4. **Roles.** Owner, admin, member and guest, separate from the roles on files (AUTH-01). Owners and admins administer the organization's members, invitations, domains, groups and settings; only owners make or change owners, and an organization keeps at least one active owner. Guests see nothing of the directory.
5. **A session works in one organization at a time.** It remembers the one its person chose and falls back to the first they belong to; every request's context names that organization and the person's role there. Someone signed in who belongs to none can only answer invitations.
6. **Groups** belong to an organization, hold people and other groups, and never come to hold themselves. A person is in every group above theirs.
7. **The database holds it apart.** Every file and its content carry their organization, with constraints between them; a store answers only within the organization it is asked about.

## Consequences

- Migration steps 5 to 7 add the organizations, their members, invitations, domains and groups, move files and their content into organizations, and give sessions their organization and accounts whether their address was verified.
- A new port, `MEMBERSHIPS`, lets the accounts module ask the organization module who belongs where without either knowing the other.
- Admin's settings are open to an organization's owners and admins for their own organization; the deployment's stay with the deployment's administrators.
- The organization module offers its capabilities over HTTP to Admin, and its directory (the organization, its members and groups) to programs as well.
