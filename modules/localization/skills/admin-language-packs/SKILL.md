---
name: admin-language-packs
description: Language and region for an organization, and its language packs - the default interface language, format region and time zone, the languages people may choose, the organization's own texts for a language published in versions and checked first, translation glossaries, and publishing an earlier version again. For an administrator's agent; read it before changing a localization setting or publishing a language pack.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Language, region and language packs

Open Workspace {{version}}. Use this when an organization's people should start in another language, region or time zone, when a language should be offered or withdrawn, or when the organization wants its own words in the interface: a product's name, a term its people use, a correction to the release's translation. An organization's **language pack** for a language holds texts by message id, each with the English it was written for; it is published in versions, shown to the organization's members at once and before the release's own, and checked before it is published. The defaults are in Admin › Account › Language and region; the packs in Admin › Account › Language packs.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization`: `setting:localization.uiLocale`, `setting:localization.formatLocale`, `setting:localization.timeZone`, `setting:localization.followDevice` and `setting:localization.allowedUiLocales`, each with its value, its lock and its version. With scope `deployment`, which only the deployment's administrators may read: `setting:localization.fallbackUiLocale` and `setting:localization.catalogMode`. An organization's administrator does not see those two; `capability:localization.catalog.list` tells them how the deployment provides packs.
- `capability:localization.catalog.list`: each interface language, whether the release translates it completely, partly or not yet, how the deployment provides packs, and the organization's current pack of each with its version.
- `capability:localization.catalog.get` with a `locale`: the pack's texts at its current version, or a `version` asked for, and every published version.

## Steps

1. **Defaults and choices.** Change with `capability:admin.setting.change` from the version read: the interface language, the format region and the time zone people start with (each person may choose their own unless locked; a `lock` with a reason fixes it), whether a person's display follows their device's time zone, and the languages people may choose, as language tags such as `en-US` or `zh-CN`.
2. **A pack.** Read the current one first. A version holds exactly the texts it is published with, so a new version is the current texts with the changes, not the changes alone. Each text is `source` (the English it translates, as the release has it now), `text` (in ICU MessageFormat, with the same arguments as the source and no markup) and `reviewed` (whether a person reviewed it). Check it with `capability:localization.catalog.validate`: problems refuse a pack, warnings do not; read both to the administrator. Then `capability:localization.catalog.publish` with the `locale`, the `entries`, an optional `glossary` and `expectedVersion`, the current version (0 for the first). It shows to every member at once: ask first.
3. **A glossary**, the terms a pack must use: `capability:localization.glossary.get`, and `capability:localization.glossary.save` with its `id`, `from` (English) and `to` (the pack's language), its `terms` (each source and target) and `expectedVersion` (0 for a new one). Name it in the pack's `glossary` and validate again. A glossary also serves translation (skill `admin-translation`).
4. **A language the release does not translate yet.** Its pack can be published only where the deployment manages packs: `setting:localization.catalogMode` `managed`, the variable `WORKSPACE_I18N_CATALOG_MODE`, set on the server by its administrator. Such a language is not offered to people yet.

## Outside the workspace

The texts are the administrator's or their translators' to write; you may draft, but say which texts no person reviewed and keep `reviewed` false for them. The deployment's mode is set on the server's machine.

## Verify

- `capability:localization.catalog.get` with the `locale`: the new version, its texts and what it restores, if anything.
- `capability:admin.setting.list`: the defaults in effect with their locks.
- Ask the administrator to look at a page in that language. You cannot see what people see.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| The pack is refused with problems | A message id the release does not have, broken ICU syntax, arguments that differ from the source, or markup: each problem names its message. Correct and validate again. A glossary term not used is only a warning |
| The pack is refused: the release has no texts of its own for the language | The deployment does not manage packs: only `WORKSPACE_I18N_CATALOG_MODE=managed` allows it |
| `conflict` on publish | Someone published since it was read: read the new version and start from it |
| A text shows the release's words | Its `source` is no longer the release's English, which changed: translate the new source |
| A language cannot be chosen by people | It is not in `setting:localization.allowedUiLocales`, or the release does not translate it yet |
| `forbidden` | The caller is not an owner or administrator of the organization; or, for scope `deployment`, not an administrator of the deployment |

## Undo

- `capability:localization.catalog.rollback` with the `locale`, an earlier `version` and `expectedVersion` the current one publishes that version's texts again as a new version. Nothing published is lost.
- A default changed with no `value` takes the deployment's again; `capability:admin.setting.history` has the value before.
