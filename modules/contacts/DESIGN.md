# Contacts design

## Data and access

Migration 312 adds `personal_contacts` on SQLite and PostgreSQL. Its primary key is the organization, address-book owner and opaque contact id. The public model lives in [contracts](contracts/index.ts). Every update specifies the contact version it reviewed. Both database adapters serialize writes and commit the contact and its events together. The database move order includes the new table. No existing workspace data needs rewriting.

A signed-in member, or an authorized program acting for that person, can use that person's `contacts.list` resource. A guest has no personal address book. The subject resolver uses the active organization membership at read time, including when a waiting Flow resumes or a subscriber requests an earlier event. Creating a contact never creates an account, a directory member or a resource grant. The identifier of a contact from another book is unavailable to the caller, including organization administrators.

The page, HTTP, MCP, CLI and Flow use the same capability registry. The four created, updated, deleted and merged events declare the actor as their audience. The event has the address-book owner as its subject and carries contact identifiers and revisions. Private event subscriptions, browser replay, administrator event reports and Flow runs apply the audience before exposing it.

## International data

The original display name is kept whole. Optional given, family, prefix and suffix fields describe only what the person or provider supplied. A supplied reading is searchable without replacing the name. The public phone records preserve the typed number. An explicit international number can also have an E.164 form. Different extensions stay distinct. Postal addresses keep their country, street lines, optional regional fields and any supplied formatted address. A birthday is a calendar month and day with an optional year; February 29 is a valid birthday when no year was supplied.

## Providers and conflicts

The native address book supports lookup, search, update, deletion and manual merge. Its vCard import source reads UTF-8 text in vCard 3.0 and 4.0 through `contacts.source.import`. It accepts FN, N, EMAIL, TEL, ADR and BDAY and keeps the upstream UID. A missing UID uses the hash of the unfolded source record. An unchanged file can therefore be safely processed again. A malformed supported field rejects the whole import before any rows are created. Unknown fields are ignored. Supported addresses need a two-letter country in ADR or its CC parameter. Binary and quoted-printable encodings of supported fields are outside this importer's scope. [vCard 3.0](https://www.rfc-editor.org/rfc/rfc2426) and [vCard 4.0](https://www.rfc-editor.org/rfc/rfc6350).

A duplicate suggestion requires a matching whole name, email or explicit international phone. The owner chooses which contact to keep. The kept name and birthday take precedence. A missing birthday is taken from the other contact, and both sets of distinct emails, phones, addresses and source references survive. The two versions must still match when the merge runs. It emits an update for the surviving entry, deletion for the absorbed entry, and a merge referencing both.

## Interface and provider scope

The list, details, editing and review of one suggested duplicate follow the [measured Google Contacts screens](../../docs/ui/contacts.md). Import is a file operation. There is no live CardDAV, Google People or Microsoft Graph synchronization in this provider.

### Recovery and personal contact management

Moving a contact to Trash archives its editable fields, source IDs, version and label membership before removing it from the live catalog in the same transaction. Archived rows are scoped to the workspace and owner. Reads enforce a 30-day cutoff even between physical sweeps. A merge also records the previous survivor and resulting version so undo cannot overwrite a later edit. Recovery skips labels deleted since the snapshot. Selection mutations validate all requested versions inside a transaction. CardDAV deletion shares the archive and preserves its ETag preconditions.
