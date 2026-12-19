---
name: admin-contacts
description: Administering organization shared external contacts, automatic Other contacts capture, and CardDAV synchronization for Open Workspace Contacts. For an administrator's agent; read it before creating, updating or deleting shared external contacts or changing Contacts settings.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Contacts administration

Open Workspace {{version}}. Use this when an administrator manages organization-wide shared external contacts (vendors, partners, clients), controls whether interactions automatically populate members' Other contacts, or enables/disables CardDAV synchronization. Shared external contacts are managed in Admin › Apps › Contacts.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, token, or key into this conversation.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Removing a shared external contact removes it from every member's directory and PeoplePicker immediately; disabling CardDAV stops phone and desktop sync for all members. State the impact and wait for confirmation.
3. **Say what you could not verify.** Note any external CardDAV client setup (Apple Contacts, Thunderbird, DAVx⁵) that requires manual acceptance outside the server.
4. **Read, then change.** Inspect current shared external contacts (`capability:contacts.external.list`) and settings (`capability:admin.setting.list`) before changing them.

## Check first

- `capability:contacts.external.list`: inspect current shared external contacts, their versions, and optional department visibility scopes.
- `capability:contacts.external.get`: inspect one shared external contact by `id`.
- `capability:admin.setting.list` with scope `organization`: check `setting:contacts.otherContacts.autoCapture` (defaults to `true`) and `setting:contacts.carddav.enabled` (defaults to `true`).

## Steps

1. **Configure Other contacts auto-capture:** update `setting:contacts.otherContacts.autoCapture` via `capability:admin.setting.change` with the version read from `capability:admin.setting.list`.
2. **Configure CardDAV synchronization:** update `setting:contacts.carddav.enabled` via `capability:admin.setting.change` to turn CardDAV on or off for the organization.
3. **Create a shared external contact:** call `capability:contacts.external.create` with `contact` (`name`, `emails`, `phones`, `addresses`, optional `company`, `title`, `notes`, and optional `departmentIds` to scope visibility under department directory visibility).
4. **Import a CSV:** use `capability:contacts.external.import` with `csv` and optional `departmentIds`. Preview first. Show the administrator the sample, counts and audience. Only after confirmation repeat the same input with `commit` set to true. Omitted departments share the contacts across the organization.
5. **Update a shared external contact:** read its current `version`, then call `capability:contacts.external.update` with `id`, `expectedVersion`, and updated `contact`.
6. **Delete a shared external contact:** confirm with the administrator, then call `capability:contacts.external.delete` with `id` and `expectedVersion`.

## Outside the workspace

CardDAV synchronization requires configuring each member's phone or desktop client (Apple Contacts, Thunderbird, or Android DAVx⁵) against `/workspace-api/carddav/`.

## Verify

- Call `capability:contacts.external.list` and `capability:contacts.addressbook.search` to confirm created or updated shared external contacts appear under expected visibility rules.
- Call `capability:admin.setting.list` to verify `setting:contacts.otherContacts.autoCapture` and `setting:contacts.carddav.enabled` reflect the new values.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `conflict` | The shared external contact or setting changed concurrently; read its current version and retry |
| `forbidden` | The caller is not an organization owner or administrator |
| `invalid_input` | Check email format, phone number, two-letter address country code, or field length bounds |

## Undo

- **Update:** call `capability:contacts.external.update` with the previous fields and current `version`.
- **Settings:** call `capability:admin.setting.change` with the previous boolean value and current version.
- **Delete:** recreate the shared external contact with `capability:contacts.external.create`.
