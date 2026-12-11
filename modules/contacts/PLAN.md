# Contacts implementation plan

## P1 and the Contacts portion of G7

| Check | Where it runs |
| --- | --- |
| Create an outside contact without admission or inherited permissions. Look up names and supplied readings, structured phones and postal addresses, and birthdays with an optional year. | [HTTP and MCP on SQLite and PostgreSQL](../../apps/api/src/personal-contacts.test.ts) |
| Register personal actions and event starters. A real Flow reads its owner's new contact; a colleague's Flow receives no run. The same person in another organization has a separate book. | [Assembled workspace](../../apps/api/src/personal-contacts.test.ts) |
| Preserve provider UIDs during a merge, skip a repeated import, reject an invalid import atomically and reject a stale edit. | [Both database adapters](../../apps/api/src/personal-contacts.test.ts) |
| Create, edit, search by reading, import a vCard, inspect a duplicate, merge and delete through the page. Verify desktop and phone layouts. | [Chromium](../../tests/contacts.spec.ts) |
| Keep the whole name, the original phone and the address as written, across scripts. | [Normalization tests](server/structures.test.ts) |

## BP50: Contacts across the workspace

| Check | Where it runs |
| --- | --- |
| Core `ADDRESS_BOOK` & `ADDRESS_BOOK_DIRECTORY` ports unify Directory (strictly enforcing BP51 `directoryVisibility`), visible groups (BP25 `discoverable` + BP51), personal contacts, Other contacts, shared external contacts and labels over HTTP & MCP with guest and cross-org isolation. | [SQLite and PostgreSQL](../../apps/api/src/contacts-bp50.test.ts) |
| Other contacts auto-capture (Drive share, Mail, Calendar), `contacts.otherContacts.autoCapture` setting, promote to contacts and dismiss; Admin shared external contacts CRUD with optimistic versioning and department visibility scoping. | [SQLite and PostgreSQL](../../apps/api/src/contacts-bp50.test.ts) |
| Personal labels CRUD, assignment, filter and `contacts.label.resolve`; Google/Outlook CSV import, formula-injection-neutralized CSV export and RFC 6350 vCard 4.0 export; Merge & Fix duplicate pairs. | [SQLite and PostgreSQL](../../apps/api/src/contacts-bp50.test.ts) |
| RFC 6352 CardDAV (`/.well-known/carddav`, `OPTIONS`, `PROPFIND`, `REPORT` multiget/query, `GET`/`HEAD`, `PUT`, `DELETE`, ETag `If-Match`/`If-None-Match` 412/304, auth & cross-user/cross-org isolation, `contacts.carddav.enabled`). | [SQLite and PostgreSQL](../../apps/api/src/contacts-bp50.test.ts) |
| Contacts tabs (My contacts, Other contacts, Directory, Shared external, Merge & fix), Admin shared external contacts UI, labels, CSV/vCard import/export, shared `PeoplePicker` + hover cards, desktop (1440×900) & mobile (390×844) zero horizontal overflow, and `zh-CN` localization. | [Chromium](../../tests/contacts-bp50.spec.ts) |

Selection, compact navigation, recoverable deletion and conflict-safe merge undo are covered by the [management scenario](../../tests/contacts-management.spec.ts) and [personal address-book tests](../../apps/api/src/personal-contacts.test.ts).

The cross-product GAT-27 and the remaining provider work are tracked in [#23](https://github.com/dream-num/open-workspace/issues/23).
