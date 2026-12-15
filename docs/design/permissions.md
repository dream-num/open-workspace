# Permissions on files and documents

Status: accepted as the target of work package W5 on 2026-11-20. Steps W5a and W5b are built (2026-11-21): roles, grants on users, groups and members, inheritance, the P0 settings with folder ceilings and organization floors, explanation, capabilities on every file, every Drive route, capability and documents call checked, the Share dialog and "Shared with me" ([architecture.md, section 8](../architecture.md#8-identity-organizations-and-authorization)). W5c is built with W8 (2026-11-21), where the editors and conversions run through the collaboration service: the editors follow the person's role through the SDK's permission points, the service checks every way into it, and exports are refused by the document's settings. Read-only public links have an expiry and optional password. Expiring individual grants, general access requests, transfer and leaving as capabilities of their own are P1. Leaving removes one’s own grant today.

This is the detail of the architecture's section 8 for Drive and the editors. It answers AUTH-01 to AUTH-13 of the [requirements](../requirements.md), DOC-05, and the acceptance scenarios AT-05, AT-06, AT-07 and AT-19. It was written from two things: the requirements' action-level authorization, and the per-document permission panel of products such as Lark Docs, which lets an owner decide who may copy, download, comment and invite. The question it settles is how the two fit: **a role says who someone is on a file; a setting says how much that role may do there; a policy says how far a setting may go.**

Settled by the owner of the project on 2026-11-20: editors add people by default; whoever creates a document manages it; an organization's administrators manage any document's settings and access from Admin without seeing its content; they may loosen, tighten and lock; there is no level for departments.

## 1. The three layers

| Layer | Who sets it | Where | Example |
| --- | --- | --- | --- |
| Grant | Whoever may share the file | The Share dialog | Mei is an editor of this folder |
| Setting | A manager of the file or folder | Permission settings, behind the Share dialog | Only editors may download |
| Policy | The organization's administrator, within what the deployment allows | Admin | Nobody shares outside the organization; viewers never download |

Each layer can only narrow what the one above it leaves. A grant gives a role. A setting moves the line for some actions among the roles. A policy fixes how low a setting's line may go, or takes the choice away. The answer to "may this person do this here" is the intersection (AUTH-06), together with what the application acting for the person was allowed and, for a mounted source, what the source says now.

## 2. Subjects, roles, actions

**Subjects.** A grant names a user, a group, all members of the workspace, or a link. Chat adds a fifth, a conversation, whose members it answers for, so that a file sent there follows the conversation's membership ([decision 0026](../decisions/0026-chat-files-and-guests.md)). A guest is a user whose membership is a guest's; an agent is never a subject of its own and acts within what its person has ([architecture.md, section 15](../architecture.md#15-agents-mcp-and-automation)).

**Roles** (AUTH-01), in order: viewer, commenter, editor, manager. The owner of a file in a personal Drive is a manager who cannot be removed and who alone can hand the file over. A team Drive has no owner; its managers manage.

**Actions** (AUTH-02). The Drive module registers these for its resource types. The interface shows roles; every check is on an action.

| Action | Means |
| --- | --- |
| `read` | Open the file, read its current content, see its preview and cover, find it in a list or a search |
| `comment` | Add comments |
| `edit` | Change the content |
| `create_child` | Create or upload inside a folder |
| `move`, `trash`, `restore`, `delete` | Organize; `delete` is for good |
| `list_access` | See who has access |
| `share` | Give other people access, up to one's own role |
| `manage_access` | Change or remove other people's access, change the settings, hand the file over |
| `copy` | Copy content out of the editor |
| `duplicate`, `print`, `download`, `export` | Take a whole copy: a copy in Drive, paper, the stored bytes, a converted file |
| `read_history`, `restore_version` | Version history |
| `read_activity` | See who opened the file |
| `protect` | Create protected parts inside a document |

A module with a different meaning of access (mail, chat, calendar) registers its own actions and does not use this table (AUTH-13).

## 3. What a role may do

"Setting" means the line is drawn per file, by the setting named; everything else is fixed.

| Action | Viewer | Commenter | Editor | Manager | Decided by |
| --- | --- | --- | --- | --- | --- |
| `read` | yes | yes | yes | yes | role |
| `comment` | setting | yes | yes | yes | setting `comment` |
| `edit`, `create_child` | no | no | yes | yes | role |
| `read_history`, `restore_version`, `protect` | no | no | yes | yes | role |
| `list_access` | setting | setting | setting | yes | setting `collaborators.view` |
| `share` | setting | setting | setting | yes | setting `collaborators.invite` |
| `manage_access` | no | no | no | yes | role |
| `move`, `trash`, `restore` | no | no | no | yes, where source and target allow | role |
| `delete` | no | no | no | owner, or a manager of the team Drive | role |
| `copy` | setting | setting | setting | yes | setting `copy` |
| `duplicate`, `print`, `download`, `export` | setting | setting | setting | yes | common `take_out` limit and the individual setting for that action |
| `read_activity` | no | no | setting | yes | setting `activity.view` |

This is the requirements' default table with its three open rows filled: "managing access" stays with managers, "move and delete" stays with managers, and "download and export, decided by policy" becomes a setting that policy can cap. Everyone can remove their own access.

Rules for giving access, whoever gives it:

- Nobody gives more than their own role, and nobody changes or removes someone whose role is higher than theirs.
- Sharing again is not managing (AUTH-05): `share` adds people; only `manage_access` changes or removes others.
- Access to one file does not show its folder or its siblings (AT-06). The breadcrumb shows only what the person can read.

## 4. The settings

The panel a manager opens from the Share dialog. A setting's value is the lowest role that may do the action; "no one" exists only where policy puts it. The panel this design started from had the items behind `collaborators.view`, `collaborators.invite`, `copy`, `take_out`, `comment`, `link.password`, `activity.view` and `mentions.request`; the others are added.

| Setting | In the panel | Governs | Choices | Default | Phase |
| --- | --- | --- | --- | --- | --- |
| `collaborators.view` | Who can see who has access | `list_access` | viewer, editor, manager | viewer | P0 |
| `collaborators.invite` | Who can add people | `share` | viewer, editor, manager | editor | P0 |
| `copy` | Who can copy content | `copy` | viewer, editor, manager | viewer | P0 |
| `take_out` | Common minimum for copying whole files out | `duplicate`, `print`, `download`, `export` | viewer, editor, manager | viewer | P0 |
| `duplicate`, `print`, `download`, `export` | Each may require a higher role than the common minimum | Only the named action | viewer, editor, manager | viewer | P0 |
| `comment` | Who can comment | `comment` | viewer, commenter, editor | commenter | P0 |
| `files.publicLinkPassword` | Require a password even on previously issued links | Opening a public view | off, on | on | built |
| `external` | Who can invite people from outside the organization | Whether a grant may name a guest | no one, manager | manager where the organization admits guests | P0 |
| `general` | General access | A grant to all members of the workspace | restricted; members, as viewer, commenter or editor | restricted | P0 |
| `files.publicLinks` | Public text views of Office files | Create and open | off or read only | off | built |
| `files.publicLinkDays` | Maximum lifetime in whole days | Create and open | 1 to 365 | 7 | built |
| `requests` | Who can ask for access | Access requests | off, members | members | P1 |
| `mentions.request` | Asking for access to files this document mentions | Requests started from a mention | anyone who can read this document, manager | readers | P1 |
| `activity.view` | Who can see who opened the file | `read_activity` | editor, manager | editor | P1 |
| `watermark` | Readers see their own name across the page | A watermark with the reader's name | off; viewers and commenters; everyone | off | P1 |
| Expiry on a grant | Access that ends on a date | The grant itself | a date | none | P1 |

Notes on the choices:

- **One panel item became two.** "Who can view, invite and remove collaborators" is split into seeing and adding, and removing others is `manage_access`, which is fixed to managers. A viewer who could remove other viewers is hard to explain and nobody asked for it.
- **Taking a whole copy is one setting, four actions.** A copy in Drive belongs to whoever made it, so it escapes the file's settings just as a download does. The actions stay separate underneath, because a mounted source may allow reading and forbid export (NC-04), and a policy may forbid export alone.
- **Commenter is a role and comment is a setting.** With the default, commenters and above comment, which is the requirements' table. Set to viewer, everyone who can read may comment; set to editor, a commenter is a viewer on this file.
- **Editors add people by default and do not manage.** This follows the requirements' default that editors cannot manage access, and the common default that an editor can bring a colleague in. The owner of the project confirmed this default.

**Settings on a folder are ceilings for what is inside.** A file's effective setting is the strictest of its own value, its folders' values and the Drive's. A folder set to "only editors download" guarantees that nothing inside can be downloaded by a viewer, whatever the file says. Grants add up downwards (AUTH-03) and settings narrow downwards; neither can lower someone's role on a child, so P0 keeps the rule that access is not reduced below what a folder gives. The file's own value is stored and not rewritten: moving it out of the folder restores it, and the explanation says which folder limits it (AT-07).

**Policy.** Organization policy lives in the configuration service as constraints, which combine by intersection and are never widened by a lower layer (CFG-04):

| Policy | Effect |
| --- | --- |
| Floor of a setting | The lowest role a setting may be put to in this organization, or "no one". The panel shows the excluded choices as locked, with the reason |
| Defaults for new files | The value each setting starts with |
| Sharing outside | Off, allowed for listed domains, or on. Caps `external` |
| Links for anyone | Off by default (AUTH-05). When on: the highest role, whether a password is required, the longest life |
| Guests | The highest role a guest may hold; whether a guest may add people or take copies |
| Taking over | Whether an administrator may take a file over at all, for how long, and whether a second administrator must approve. [Section 5](#5-who-manages) |

Classification, approval before sharing outside and limits on what models may read are P1, through `PolicyExtension`, which can only add limits (AUTH-12).

## 5. Who manages

Managing is a ladder, not one role. Each level manages what is below it and is bound by what is above it.

| Level | Who | How someone gets there | Manages |
| --- | --- | --- | --- |
| Document | Its creator, and anyone made a manager of it | Creating a file makes its creator a manager of it, wherever it is created | Who has access to the document, and its settings |
| Folder | The managers of a folder | Creating the folder, or a grant on it | Everything inside, by inheritance, and the folder's settings, which are ceilings |
| Drive | The member, in a personal Drive. The managers of a team Drive | Being the member. Being appointed when the team Drive is made, later by its managers or an administrator | Everything in the Drive, its members, its ceilings and its defaults |
| Organization | The owner and the administrators of the organization, a Drive administrator, and an auditor who only reads | An organization role | The policy for every file. In Admin: the settings and the access of any one document, without its content |
| Deployment | Whoever runs the installation | Running it | The limits every organization works within. Sees no organization's documents |

**The creator manages; the owner is something else.** In a personal Drive the creator is the owner: a manager who cannot be removed. In a team Drive the file belongs to the Drive, and the creator's manager role is a grant like any other, which the Drive's managers can change (DRV-02). So an editor of a team Drive decides the settings of what they create, and cannot delete it for good or keep the Drive's managers out. A team Drive that wants one hand on everything turns this off (`creators.manage`, on by default); creators then keep the role they have in the Drive.

**Organization roles for files** (ADM-03). Members and guests have none of these.

| Role | Reaches |
| --- | --- |
| Owner, administrator | All of the organization's administration, the files page included |
| Drive administrator | The files page and the Drive policy. Not members, not other modules |
| Auditor | Reads the files page, the policy and the audit log. Changes nothing |

### What an administrator does from Admin

The Drive module contributes a files page to Admin (ADM-02). An administrator does not have to be a collaborator of a document to find it there.

What the page shows is about the document and never from inside it: name, kind, owner, place, size and dates; who has access and through what; links; each setting in effect and where it comes from. Looking is recorded too, because a name can say a lot.

| Act | Effect | What the document's managers see |
| --- | --- | --- |
| Change a setting, in either direction | The administrator's value takes the place of the document's own. It stays within the organization's policy and under the folders' ceilings | "Set by an administrator", with who and when |
| Lock a setting | The document's managers cannot change it until an administrator unlocks it | The setting is locked, by whom and why |
| Remove someone's access, revoke a link | As a manager would | The change, marked as an administrator's |
| Add a manager, hand the file to another owner | For a file whose owner left or cannot be reached (DRV-02) | The new manager; the previous owner is told |
| Trash, restore, delete for good within the retention policy | As the owner would | The change, marked as an administrator's |
| Take over | The administrator gets access to the content, for a stated reason and until a stated time | An entry in the access list, "Administrator, taken over, until …"; the owner is told |

Rules:

- **Managing is not reading** (AUTH-01, ADM-03). None of these acts opens the content except taking over. An administrator who gives themselves access has taken over, and it is treated as that. Giving anyone access from Admin tells the owner.
- **An administrator may loosen, tighten and lock**, and is still bound: by the organization's policy, which is changed in its own place by its own audited act, and by the deployment's limits.
- **Every act is a capability** that needs its organization action, runs through the same pipeline and leaves an audit record with who acted, on what, the value before and after, and for a lock or a takeover the reason. None is offered to MCP (ADM-06).
- **Taking over is off until the organization turns it on.** Its policy says how long one may last and whether a second administrator must approve.

**Built (W13).** Admin › Apps › Files with `drive.admin.file.search`, `.get`, `drive.admin.setting.change`, `drive.admin.access.grant`, `.revoke` and `drive.admin.file.transfer` (modules/drive/server/admin.ts), over the authorization service's `administer*` (modules/authorization). An administrator's value is the file's own value, marked as theirs with who and when, and a lock is kept with it; a manager's later change clears the mark, and a locked setting refuses the manager with the reason. Handing a file over makes the previous owner an editor while they belong to the organization, as Google's transfer does, and publishes `files.file.transferred` so that a flow can tell them. The organization roles for files are the organization's owner and administrator; the Drive administrator and the auditor, and taking over, are not built.

**What a manager sees for each setting** follows from the ladder, in the form Admin uses for configuration (ADM-04):

```ts
interface SettingInEffect {
  key: string;
  value: Role | "none";
  from: "default" | "document" | "folder" | "drive" | "administrator" | "policy";
  where?: ResourceRef;                                   // the folder or Drive whose ceiling applies
  locked?: { by: "administrator" | "policy"; reason?: string };
  choices: { value: Role | "none"; available: boolean; excludedBy?: "folder" | "drive" | "administrator" | "policy" }[];
}
```

### Why there is no level for departments

A level between the team Drive and the organization, an administrator of one department's documents, would need a department tree with authority attached to it. The identity standards do not carry one:

| Standard | Carries | Does not carry |
| --- | --- | --- |
| OpenID Connect, SAML | Who signed in, and whatever attributes the provider is set up to send | Any agreed attribute for a department or for administrative reach |
| SCIM (RFC 7643) | Users and groups; in its enterprise extension a department as plain text and a reference to the person's manager | A tree of departments, or who administers one |
| IPSIE drafts of the OpenID Foundation | That an application maps the provider's groups to its own roles | Departments |

Each product that has department administrators defines them in its own way, so building one here would mean a private model that no directory could fill. The ladder therefore uses what the standards do carry, which is groups:

- A group can be the subject of a grant, so a department that wants a space of its own gets a team Drive whose managers are its group.
- An organization role (Drive administrator, auditor) can be given to a group that comes from the directory. In P0 roles are given to members one by one; mapping from groups comes with SCIM (ID-06, P1).

### Team Drive boundary (W15)

The Drive resolver adds membership roles and Drive ceilings to the same authorization checks used for files and editors. Explicit removal from the Drive makes all of its files unavailable to that member, even when a file still has a separate grant. The Drive's restrictions also cover guest access, sharing outside its membership, and taking copies as a viewer or commenter. The [Drive role table](../../modules/drive/DESIGN.md#team-drive-roles-w15) describes the five membership roles.

The Drive owns the files it holds. Creator management is a default grant that can be changed or revoked. The organization administrator can appoint a Drive manager and manage Drive settings without becoming a file collaborator.

## 6. Deciding

```text
decide(context, resource, action)
  1  subjects   = the user, their groups, "members" if they are one, the link their session holds
  2  role       = the highest role any subject has on the resource or a folder above it
                  none: refuse, without saying whether the resource exists
  3  line       = the action's fixed role, or the strictest of the setting on the resource
                  (an administrator's value in place of the document's own), on the folders
                  above it, and the organization's floor
                  role below line: refuse, naming what drew the line
  4  policy     = sharing outside, guest limits, the deployment's limits
     source     = for a mounted file, what the source answers now
  5  delegation = the application's scopes, the task's resources and actions, the session's limits
  allowed only when every step allows; unknown and unsupported are refusals
```

This is stage 5 of the execution pipeline ([architecture.md, section 7](../architecture.md#7-capabilities-and-the-execution-pipeline)), behind the authorization service's four questions: one check, many checks, capabilities, explanation.

**Capabilities** (AUTH-11) travel with every file a client receives: `canRead`, `canComment`, `canEdit`, `canCreateChild`, `canMove`, `canTrash`, `canDelete`, `canSeeAccess`, `canShare`, `canManageAccess`, `canCopy`, `canDuplicate`, `canPrint`, `canDownload`, `canExport`, `canReadHistory`, `canReadActivity`, `canProtect`. A client shows and hides by them and never works out a role itself.

**Explanation** (AUTH-04) says where the answer comes from:

```ts
interface AccessExplanation {
  role: Role | null;
  sources: { via: "direct" | "group" | "folder" | "drive" | "members" | "link"; on: ResourceRef; role: Role }[];
  actions: Record<Action, {
    allowed: boolean;
    limitedBy?: { kind: "role" | "setting" | "policy" | "source" | "delegation" | "part"; where?: ResourceRef; needs?: Role };
  }>;
}
```

Removing a folder's grant does not remove a grant given directly on a file inside it, and the Share dialog lists both so nobody believes access is gone when it is not. A link for anyone is a channel of its own: removing a member does not close it, and the interface says so (AUTH-10).

## 7. Where it is enforced

Every way in checks (AUTH-07). A hidden button is not a check.

| Action | The server refuses at | The editor shows it by |
| --- | --- | --- |
| `read` | Every route and tool that returns a name, content, a preview, a cover or a search hit; the collaboration service's `readUnitData` step | Not opening |
| `edit` | The save route, and the collaboration service's `submitChangeset` step for every change that is not only comments | The unit's editable permission point: the document is read-only, and Univer says so when someone types |
| `comment` | The `submitChangeset` step for a change that is only comments, and the comment service's add, reply and edit | The comment permission point |
| `download`, `export` | The download route, the Exchange Service's `export` step when a conversion runs, the export tool; each also asks that the person passes every protected part | File › Download disabled, with the reason; refused for a protected part, with the parts named and a way to ask for access |
| `duplicate` | The copy route and the copy tool, which also ask that the person passes every protected part | File › Make a copy disabled; refused for a protected part, with the parts named and a way to ask for access |
| `share`, `manage_access`, `list_access` | The access routes | The Share dialog shows what the person may do |
| `copy` | Nowhere: the content is already in the reader's browser | The copy permission point: copying is off in the editor |
| `print` | Nowhere: printing happens in the browser | The print permission point; File › Print disabled |

**What limiting copy and print is worth.** Someone who can read a file has its content. Turning off copy and print removes the easy ways, and the server really does refuse download, export and duplicate. Neither stops a screenshot or retyping. The panel says this in one line, and the watermark setting exists for that reason. Content that must not leave is not shared for reading.

**Fit with Univer.** The SDK has the same actions and a place to answer them, so the editors do not need their own rules:

| Ours | Univer `UnitAction` | Permission point in the editors |
| --- | --- | --- |
| `read` | `View` | Workbook view |
| `edit` | `Edit` | Editable: workbook, document, presentation, base, board |
| `comment` | `Comment` | Comment: the same five |
| `copy` | `Copy` | Copy: the same five |
| `print` | `Print` | Print: workbook, document, presentation, board |
| `export` | `Export` | Export: the same five |
| `duplicate`, `share`, `manage_access` | `Duplicate`, `Share`, `ManageCollaborator` | Workbook only; elsewhere the application's own menus |
| `read_history`, `restore_version` | `ViewHistory`, `RecoverHistory` | Workbook |
| `protect` | `CreatePermissionObject` | Protected ranges and sheets; sections, slides and elements in the other editors |

- In the browser the editors use the collaboration client's `IAuthzIoService`, which asks the server's authorization routes (`/universer-api/authz/…/batch_allowed`). The server answers each `UnitAction` with the workspace's action for that file and that person, so the SDK's own menus, shortcuts and context menus follow the same answer as the application's. For PDFs the application passes the file’s edit capability to the SDK when mounting its UI and registers its print plugin only where the file permits printing.
- On the server every step of the collaboration service asks the workspace: `readUnitData` and joining a room need `read`, `submitChangeset` needs `edit`, or `comment` for a change made only of comments (`isCommentOnlyChangeset`). It refuses with `PERMISSION_DENIED`. Each participant is checked as themselves (DOC-05).
- People in an open document are checked again every two seconds. When anyone's rights there changed, the service sends the room `update_permission_obj` and every editor asks again; someone who may no longer read is put out of the session, and the page, which asks for the file every three seconds, closes the document (AUTH-08).
- **Protected parts** (PP1) are permissions on something inside a document: a range, a sheet, a section, a slide. They narrow what an editor of the document may change and never widen what a viewer may do. The SDK keeps which part is protected, as an object of the document that moves with its content; the grants, to people, groups and organization roles, live in the one authorization service like every other grant ([decision 0095](../decisions/0095-protected-parts-in-the-authorization-service.md)). Every editor of the installed SDK (1.7.0-alpha.1) that protects parts is included: Sheets (ranges and whole sheets), Docs (sections, paragraphs, objects), Slides (slides, the masters and layouts, objects), Bases (tables, fields, records, views, dashboards) and Boards (objects). The PDF editor has no protection of parts.
  - **Who may what.** Viewing a part is reading the file. Protecting a part is `protect`, an editor's action, and the part is then its maker's for as long as they may edit the file (the owner, 2026-12-12). Changing a part needs `edit` on the file and then being the file's owner, the part's maker, named on the part, or a line open to every editor. Only the owner passes every part; a manager is limited until named. Changing a protection, its name, its line, whom it names, where it is, or removing it, is for its maker and for the file's owner and managers; someone it names changes what it covers and not the protection. A maker who may no longer edit the file, or left the organization, holds it no more: the file's owner and managers do.
  - **Where it holds.** On the server, before the collaboration service takes a change from anyone by any way in: an editor, an agent, a tool, a merge of a worktree (as whoever merges it) or a version restored ([Office's design](../../modules/office/DESIGN.md#protected-parts-pp1)). In the page the editors ask for each protected object as itself.
  - **Whole copies.** A copy of the file, a template or a translation of it, a download, an export, a draft kept as a copy, a forward and a publication take the content out of its protections, so each is refused to whoever does not pass every part, with the parts named. So is new content for the whole file. They may ask for access (`office.part.request`): the part's maker and the file's owner are told, or in a shared drive its managers in the owner's place; the file's other managers are not. A move to another owner or shared drive is no copy: the parts and their people go with the file. A copy's parts are whoever's made the copy. Reading, printing and copying a selection stay as the file allows.
  - **No "no one else can view".** Every reader receives the whole content, so a part hidden in the page would not be secret.

## 8. Data

In the workspace database, in both of its forms ([decision 0004](../decisions/0004-postgresql.md)). Every row has the workspace's id.

| Table | Holds |
| --- | --- |
| `grants` | Resource, subject (user, group, members or link), role, who gave it and when, optional expiry. One row per subject and resource |
| `resource_settings` | Resource, setting key, value, who changed it and when, whether as a manager or as an administrator, whether it is locked and why, a version for conditional writes. A missing row means the default |
| `drive_public_links` | One row per workspace and file, a token digest, optional salted password hash, expiry, creator, owner, revision and digest. Revocation deletes the row. |
| `access_requests` | Resource, requester, role asked for, message, the document it was asked from, state, who decided |

Policy is configuration, not a table here. Every change to a grant, a setting or a link writes an audit record with who acted and for whom.

A role is resolved along the folders above a file, by a recursive query that both databases have. A list checks its folder once and adds what is granted directly on each child (AUTH-09). "Shared with me" is the grants that name the person directly on something outside the places they can browse. A permission change takes effect at the next check; an open collaboration session is told and checked again on its next change (AUTH-08).

## 9. Capabilities offered

Defined once and served to the page, MCP and the CLI alike:

| Capability | Needs |
| --- | --- |
| `drive.access.get`: who has access, the settings in effect and the caller's own capabilities | `list_access` for the people; the caller's own part is always answered |
| `drive.access.explain` | `manage_access`, or about oneself. Built: about oneself |
| `drive.access.grant`, `drive.access.update`, `drive.access.revoke` | `share` to add; `manage_access` to change or remove |
| `drive.access.leave` | Any role |
| `drive.access.settings.update`, with the expected version | `manage_access` |
| `drive.access.transfer` | Owner |
| `drive.publiclink.get`, `drive.publiclink.create`, `drive.publiclink.revoke` | A person with `manage_access`. Creating replaces the old URL. Organization policy also applies to every anonymous read. |
| `drive.access.request`, `drive.access.decide` | A member; `manage_access` |
| `drive.admin.files.list`, `drive.admin.files.get` | The organization's action to see files in Admin: administrators, Drive administrators, auditors |
| `drive.admin.settings.update`, with lock and unlock; `drive.admin.access.grant`, `drive.admin.access.revoke`; `drive.admin.owner.transfer` | The organization's action to administer files: administrators, Drive administrators |
| `drive.admin.takeover` | Its own action, and the organization's policy |
| `office.part.list`, `office.part.explain` | `read` on the file; who a part names for those who may see who has access or manage the part |
| `office.part.protect` | `protect` on the file |
| `office.part.update`, `office.part.unprotect`, `office.part.grant`, `office.part.revoke` | Managing the file (`manage_access`) and `edit`; anyone takes themselves off a part |
| `office.part.request` | `read` on the file; decided with `workspace.request.decide` by the part's maker, the file's owner or a manager, or a shared drive's managers |

Through MCP the writing ones are off until an organization's administrator turns them on. An assistant led astray by what a document says must not be able to share it. The `drive.admin` ones are not offered to MCP.

## 10. The default client

The Share dialog follows Google's: people with their roles, and general access below. Its gear opens **Permission settings**, which is where this client goes beyond Google on purpose: Google has two switches there (editors may share; viewers and commenters may download, print and copy), and this panel has the settings of section 4. A choice that a folder or a policy excludes is shown locked with the reason. An entry a person may not use stays in its place, disabled, and says who drew the line: "Downloading is limited to editors by the folder Contracts." [ui/](../ui/README.md) records the layout when it is built.

## 11. Order of work

| Step | Delivers | Passes |
| --- | --- | --- |
| W5a | Roles, grants on users, groups and members, inheritance, the authorization service with its four questions, capabilities on every file, all existing routes and tools checked | AT-05, AT-07, AT-19 |
| W5b | The Share dialog, sharing with members and guests, "Shared with me", the P0 settings with folder ceilings and policy floors, explanation | AT-06 |
| W5c, built with W8 | The editors follow the capabilities through the SDK's permission points; download, export and duplicate refused on the server | AT-05 |
| W8, built | The collaboration service checks each participant on reading and on every change | AT-08, AT-09 |
| W13, after W5 and W6 | The files page in Admin: finding a document, its settings in effect with their sources, changing and locking a setting, removing access, handing a file over. An administrator who is not a collaborator cannot open the content | A scenario of its own for ADM-03 and AUTH-01: an administrator changes and locks a setting of a file they cannot open |
| P1 | Expiry on grants, access requests, activity, watermark, protected parts, classification and approval policy, taking over, organization roles from directory groups | |

W5 needs W4 (workspaces and members): without members there is nobody to share with.
