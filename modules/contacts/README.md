# Contacts

A personal address book. Organization membership and access to shared work stay with Organization and Authorization.

| | |
| --- | --- |
| Work packages | P1, G7, BP50 in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-06, COM-08, GLB-039, GLB-049, CNT-001 to CNT-012 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Contacts measurements](../../docs/ui/contacts.md) |
| Depends on | Platform services, Organization directory port and Authorization |
| Today | Members can select, label, export and merge personal contacts, recover them from 30-day Trash and review frequently contacted people, labels, auto-captured Other contacts, browsable read-only org Directory (under BP51 `directoryVisibility` and BP25 group visibility), administrator-managed shared external contacts, Merge & Fix duplicate review, Google/Outlook CSV and vCard 3.0/4.0 import/export, unified `PeoplePicker` + hover cards across apps, and RFC 6352 CardDAV sync. |

## Offers to others

Workspace search indexes each person's own address book (SRC-002a). An indexed contact belongs to its owner's book even when another book uses the same CardDAV UID. Only that owner can read the passage.

- `contacts.contact.list`, `get`, `create`, `update`, `delete`, `hide`, `duplicates`, `duplicates.all` and `merge` work in the current person's address book. A contact id never grants access.
- `contacts.batch.create`, `contacts.contact.trash`, `contacts.contact.combine`, `contacts.trash.list`, `contacts.trash.change`, `contacts.duplicates.dismiss` and `contacts.frequent.list` serve personal address-book management over HTTP, MCP, CLI and automation.
- `contacts.label.list`, `create`, `update`, `delete`, `assign` and `resolve` manage personal contact labels and expand them to emails and workspace user IDs.
- `contacts.other.list`, `record`, `promote` and `dismiss` manage auto-captured Other contacts (governed by `contacts.otherContacts.autoCapture`).
- `contacts.external.list`, `get`, `create`, `import` (Google or Outlook CSV preview and confirmed import), `update` and `delete` manage administrator-owned shared external contacts with optional department visibility scoping.
- `contacts.addressbook.search`, `contacts.addressbook.resolve` and `contacts.directory.list` expose the unified workspace address book and browsable Directory under BP51 & BP25 visibility rules.
- `contacts.source.list`, `contacts.source.import`, `contacts.csv.import` and `contacts.source.export` support vCard 3.0/4.0 and Google/Outlook CSV with formula-injection neutralization, alongside RFC 6352 CardDAV at `/workspace-api/carddav/` (`contacts.carddav.enabled`).
- Events cover `contacts.contact.*`, `contacts.label.*`, `contacts.other.*` and `contacts.external.*`.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | Lookup, upkeep, duplicates and original sources | Done for the personal address book and vCard import. [Acceptance on both databases](../../apps/api/src/personal-contacts.test.ts) and [browser scenario](../../tests/contacts.spec.ts). |
| G7 | International contact names, phones and addresses in GAT-27 | Contacts portion tested through the UI, HTTP, MCP and Flow. The cross-product scenario is tracked in [#23](https://github.com/dream-num/open-workspace/issues/23). |
| BP50 | Workspace-wide address-book port (`ADDRESS_BOOK`), `PeoplePicker` + hover cards across apps, Other contacts, Admin shared external contacts, browsable Directory under BP51/BP25 visibility, labels, Google/Outlook CSV & vCard import/export, Merge & Fix, and RFC 6352 CardDAV sync (migration 490) | Done (`#1151`). [Dual-DB HTTP/MCP/CardDAV acceptance](../../apps/api/src/contacts-bp50.test.ts) and [Chromium scenario](../../tests/contacts-bp50.spec.ts). Real third-party CardDAV clients awaiting owner acceptance (decision 0073). |

The supported fields, provider boundaries and event semantics are in [DESIGN.md](DESIGN.md). See [PLAN.md](PLAN.md) for the checks.
