---
name: admin-todos
description: Setting up to-dos for an organization - how long before a to-do's due time its owner is reminded, as the organization's default that each person may change, and what the reminders depend on. For an administrator's agent; read it before changing the todos setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# To-dos

Open Workspace {{version}}. Use this when an administrator wants people reminded of their to-dos earlier or later, or when reminders do not arrive. To-dos have one setting, the reminder before a due time: the organization's value is its people's default, and each person may set their own unless the organization locked it. The setting is in Admin › Apps › Todos. People's lists and to-dos are theirs and are not administered here.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization`: `setting:todos.reminderMinutes`, its value in effect, where it comes from, its lock and its version.

## Steps

1. Change the default with `capability:admin.setting.change`: `setting:todos.reminderMinutes`, minutes before a to-do's due time (30 unless changed, as Google Calendar's default notification is; 0 reminds at the due time), from the version read.
2. To fix it for everyone, give a `lock` with a reason: people then cannot choose their own. Without a lock a person's own value stays theirs.

For automatic task work, `setting:todos.allowPersonalTaskRules` limits which rules an employee may enable at organization and group level. The effective ceiling is the intersection of these lists. Each employee starts with an empty `setting:todos.personalTaskRules` and chooses their own rules with `capability:todos.rules.configure`. Read `capability:todos.rules.settings` for their choice, revision and ceiling. A person can use `capability:todos.rules.suggest` and `capability:todos.rules.accept` for one task, and `capability:todos.rules.undo` to reverse a change.

## Outside the workspace

Nothing. A reminder is a notification: it reaches phones and mail as the skill `admin-notifications` sets up.

## Verify

- `capability:admin.setting.list` again: the value, its level and its lock.
- Say that you did not wait for a reminder to arrive.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A person is reminded at another time | They set their own value, which the organization's does not change unless locked |
| No reminder arrives | The to-do has no due time, or notifications do not reach that person's phone: skill `admin-notifications` |
| The change is refused as locked | The deployment locked it, with its reason |
| `conflict` | Someone saved since it was read: read again |

## Undo

The setting changed with no `value` takes the default again; a lock is lifted with `lock` `null`. `capability:admin.setting.history` has the value before.
