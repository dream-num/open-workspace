# Organization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface Membership { workspaceId: Id<"workspace">; userId: Id<"user">; role: "owner" | "admin" | "member" | "guest"; state: "invited" | "active" | "suspended"; extra: ("drive_admin" | "auditor")[] }

interface OrganizationService {
  membership(workspace: Id<"workspace">, user: Id<"user">): Promise<Membership | undefined>;
  groupsOf(workspace: Id<"workspace">, user: Id<"user">): Promise<Id<"group">[]>;
  invite(context: ExecutionContext, email: string, role: Membership["role"]): Promise<Invitation>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `workspaces`
- `memberships` (workspace, user, role, state, source)
- `groups`, `group_members`
- `invitations` (hash, email, role, expires)

## How it works

- Signing in says who someone is; whether they are a member is looked up here afterwards. An address alone never makes a member.
- Every table of every module gets a workspace id, and a reference across workspaces is impossible by constraint.
- Groups are flat and may contain groups. There are no departments.
- An installation is expected to hold one organization: the owner of the project does not plan to host several unrelated ones. The workspace id stays on every row all the same, because the requirements ask that nothing can be read across organizations (AT-23).

## Interface

The members and groups pages in Admin follow the Users and Groups pages of the Google Admin console.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

