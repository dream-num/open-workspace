---
name: admin-translation
description: Setting up translation for an organization - turning on Translation in Chat and Document translation with a translator model, automatic translation of Chat messages as a default people may change or a value locked, and the glossaries translations keep to. For an administrator's agent; read it before changing a translation setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Translation

Open Workspace {{version}}. Use this when people should read Chat messages in their own language, or translate documents into new files, or when an administrator wants Chat translated automatically for everyone. Translation is two AI features of the models module, each with its translator model: **Translation in Chat** (`translation.chat`) and **Document translation** (`translation.documents`). Without them Chat hides its translate action and its switch. On top, automatic translation shows Chat messages written in another language already translated for each reader, with the original one click away: a value of the deployment, the organization and each person, in Admin › Apps › Translation.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:models.feature.list`: whether `translation.chat` and `translation.documents` are on, with which model for each use, and whether a call would be made now.
- `capability:translation.status.get`, as the administrator: whether a translator serves Chat messages and documents in the organization, with the reason when not, and their own automatic translation with where its value comes from and any lock.
- `capability:admin.setting.list` with scope `organization`: `setting:translation.automatic`, its value, lock and version; with scope `deployment`, which only the deployment's administrators may read, `setting:translation.automaticLock`, a reason that fixes the deployment's value for every organization. An organization's administrator does not see it there: for them, `capability:translation.status.get` and `capability:admin.setting.list` with scope `organization` show the automatic value locked, with its reason.

## Steps

1. **A translator.** Turn the features on as the skill `admin-models` says, with `capability:models.feature.enable` and `translation.chat` or `translation.documents`, choosing a model for its use. Each sends the text it translates to that model: say so, and where it goes.
2. **Automatic translation in Chat**, `setting:translation.automatic`: off by default. The organization's value is its people's default; each person turns it on or off for themselves unless a `lock` with a reason fixes it. Changing the default changes what every person who chose nothing sees: ask first. A person sets their own with `capability:translation.automatic.set`, never you for them.
3. **A glossary** keeps a translation's terms: it is the localization module's (skill `admin-language-packs`, `capability:localization.glossary.save`), from English to one language. A changed glossary makes new translations; kept ones stay as they were made.

## Outside the workspace

Nothing, unless a model connection is to be added for the translator: the skill `admin-models`. An end-to-end encrypted conversation is never sent to a translator.

## Verify

- `capability:translation.status.get`: Chat and documents served, and the automatic value as set.
- Ask the administrator to open a conversation with a message in another language. You cannot see what they see.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Chat has no translate action | `translation.chat` is off or its use has no model: `capability:models.feature.list` says why |
| The automatic setting is refused as locked | The deployment locked it with `setting:translation.automaticLock`: only the server's administrator changes that |
| A conversation is not translated | It is end-to-end encrypted, which is never sent to a translator |
| `conflict` | Someone saved since it was read: read again |
| `forbidden` | The caller is not an owner or administrator of the organization; or, for scope `deployment`, not an administrator of the deployment |

## Undo

- `setting:translation.automatic` changed with no `value` takes the deployment's default again; a lock is lifted with `lock` `null`.
- A feature is turned off with `capability:models.feature.disable`: nothing more is sent to its model. What was sent cannot be called back.
