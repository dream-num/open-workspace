---
name: admin-groups
description: Administering an organization's groups, delegated department admin scopes and, for the deployment's administrators, its organizations - making, renaming and deleting groups, adding and removing people and groups, managing IT policy exceptions on groups, listing the deployment's organizations, making a new one with its first owner and customizing the welcome for new members. For an administrator's agent; read it before changing a group or making an organization.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Groups and organizations

Open Workspace {{version}}. Use this when an administrator wants people gathered in a group, so that a file, a calendar or a rule can be given to the group at once; wants someone to administer one group without administering the organization; or, as the deployment's administrator, wants a new organization. A group holds people and other groups, never itself; what is shared with a group reaches everyone in it, through the groups it holds too. Groups are in Admin › Directory › Groups; organizations in Admin › Account › Organizations, for the deployment's administrators only.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:organization.group.list`: the groups, each with its address, description, member count and whether IT policy exceptions lock its membership; `capability:organization.group.members` for one group's direct members.
- `capability:organization.adminscope.list`: delegated department administrator scopes in the organization.
- `capability:organization.member.list`: the members, by id, for whom to add.
- For organizations: `capability:organization.organization.list`, every organization of the deployment with how many active members each has.

## Steps

1. **A group**: `capability:organization.group.save` with its `name` and optionally its `email` and `description` makes one; with its `id`, it changes them.
2. **Its members**: `capability:organization.group.add` with the group's `id`, `kind` `user` or `group` and the `member`'s id; `capability:organization.group.remove` takes one out and answers the members afterwards. Adding a group gives its members whatever was shared with this one, and taking someone out takes it away: say so, and ask first when the group has files or rules shared with it.
3. **IT policy exceptions & delegated department admins**: organization administrators set IT policy exceptions on groups via `capability:admin.setting.change` with `groupId`, read precedence via `capability:admin.setting.exception.order.get`, and define precedence via `capability:admin.setting.exception.order.set`. Any group carrying an IT exception has its membership locked to IT administrators until the last exception is removed. For delegated administration, assign a department scope via `capability:organization.adminscope.assign` and revoke via `capability:organization.adminscope.revoke`.
4. **Deleting a group**: `capability:organization.group.delete`. Its members stay members of the organization; what was shared with the group is no longer theirs through it. Ask first, and say what was shared with it, from `capability:authorization.grant.list` with the group as the subject.
5. **A new organization**, for the deployment's administrators: `capability:organization.organization.create` with its `name` and, to invite someone as an owner besides the caller, their address in `owner`. A new organization lets in only those it invites until its administrators verify a domain (skill `admin-sign-in`).

- **Effective access.** An organization administrator can read `capability:admin.setting.member` with the active member’s user ID. Compare department and group sources, locks, and effective values. Supply a proposed primary and secondary department assignment only for a transfer preview. Check resource grants separately with `capability:authorization.review.byPerson`. Neither preview applies a change.
- **The member welcome.** Read `setting:organization.welcomeLine`, `setting:organization.welcomeSkills`, and `setting:organization.welcomeSkillDepartments` with `capability:admin.setting.list`. Ask which line, published skills, and optional skill-to-department target map (JSON mapping `skillId -> departmentIds[]`) to use. Read names and IDs with `capability:copilot.skill.list`, preview with `capability:admin.setting.preview`, and save confirmed changes with `capability:admin.setting.change` and each setting's version. Verify with `capability:organization.welcome.get` as the member. Mapped skills appear only to members of the target departments (or their sub-departments) and organization administrators, while unmapped welcome skills remain visible to everyone; omitted, unpublished or personally disabled skills do not appear. Clear a setting to remove the customization.
- **Workspace starter packs.** Inspect all 10 available starter blueprints and their applied status with `capability:organization.starterpack.list`, and run a deterministic dry-run preview of selected components (`departments`, `policiesDrive`, `skills`, `approvals`, `samples`) with `capability:organization.starterpack.preview`. Apply an optional starter pack (including `blank` for Clean Slate, or `simulated-company` for the Northstar Meridian sandbox) with `capability:organization.starterpack.apply` — it works deterministically without an AI model, creates the shared Policies Team Drive with starter policy docs readable by all members when `policiesDrive` is selected, and records every created resource ID. Ask first before removing an applied pack with `capability:organization.starterpack.remove`, which cleans up only pack-owned items (trashing tracked samples/policies, unpublishing tracked skills, archiving tracked approval templates and empty departments) without touching real user data.
- **Trusted partner domains.** The page is Admin › Security › Trusted domains. Read `capability:organization.trusteddomain.list` first to see the organization's allowlist and whether enforcement (`setting:organization.trustedDomainsOnly`) is on. Add an external partner domain with `capability:organization.trusteddomain.add` (optionally with a `note`) and remove one with `capability:organization.trusteddomain.remove`. When `setting:organization.trustedDomainsOnly` is turned on via `capability:admin.setting.change`, external file sharing, guest invitations and messaging outside the organization are refused for any address outside the organization's own verified domains, internal members and the trusted domains list. Ask first before turning enforcement on or removing a domain.
- **Member group creation policy & preset target audiences (Groups for Business).** Control whether ordinary members may create their own business groups and email distribution lists via `setting:organization.groups.memberCreation` (`members` or `admins_only`, changed via `capability:admin.setting.change`). Manage named preset sharing audiences in Admin › Directory › Target audiences using `capability:organization.audience.list`, `capability:organization.audience.create`, `capability:organization.audience.update` and `capability:organization.audience.delete` backed by groups, departments or the entire organization (never admitting guests). Ask first before deleting a target audience since resources shared with it lose access granted through it.
- **Dynamic groups (rule-managed membership).** Preview a candidate rule live against the directory with `capability:organization.group.dynamic.preview` before saving. Create a dynamic group with `capability:organization.group.dynamic.create`, inspect its rule with `capability:organization.group.dynamic.get`, update its rule or metadata with `capability:organization.group.dynamic.update`, and trigger an immediate recomputation with `capability:organization.group.dynamic.recompute`. Dynamic group rules operate strictly over non-self-editable attributes (`department`, `department_and_below`, `title`, `manager`, `costCenter`, `location`, `employeeType`, `memberOf`, and admin-managed `custom.<key>` managed via `capability:organization.member.customattribute.list` and `capability:organization.member.customattribute.set`). Manual add/remove/join/leave on dynamic groups is always refused (`conflict`), and dynamic groups cannot be assigned administrator roles.

## Outside the workspace

Nothing. Who belongs together, and who administers a group, is the organization's to say.

## Verify

- `capability:organization.group.members`: the members as intended; `capability:organization.adminscope.list`: delegated department admin scopes.
- `capability:organization.organization.list`: the new organization. The invited owner joins when they accept the invitation, which only they can.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Adding a group is refused | It would come to hold itself, through the groups it holds |
| Group membership change is refused | The group carries IT policy exceptions and its membership is locked to IT administrators |
| A group's members are refused to someone | The organization shows a group's members only to the people in it and to administrators |
| Making an organization is refused | The caller is not an administrator of the deployment |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A person or a group taken out is added again, and gets back what was shared with the group.
- A group deleted is not brought back: make it again and share again what was shared with it. Ask first.
- An organization is not deleted here.
