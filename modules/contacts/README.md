# Contacts

A personal address book. Organization membership and access to shared work stay with Organization and Authorization.

| | |
| --- | --- |
| Work packages | P1, G7 in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-06, COM-08, GLB-039, GLB-049 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Contacts measurements](../../docs/ui/contacts.md) |
| Depends on | Platform services and Authorization |
| Today | Members can create, search, edit and delete personal contacts, import UTF-8 vCard files and review suggested duplicates. A person can use the page, HTTP, CLI or MCP, or start a Flow when their own contacts change. |

## Offers to others

- `contacts.contact.list`, `get`, `create`, `update`, `delete`, `duplicates` and `merge` work in the current person's address book. A contact id never grants access.
- `contacts.source.list` reports the operations of each source. `contacts.source.import` accepts a vCard file and preserves its source references, including after a merge.
- The four `contacts.contact` events carry stable ids and revisions. A Flow can use `contacts.contact.get` to read an entry under its owner's current permissions.

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | Lookup, upkeep, duplicates and original sources | Done for the personal address book and vCard import. [Acceptance on both databases](../../apps/api/src/personal-contacts.test.ts) and [browser scenario](../../tests/contacts.spec.ts). |
| G7 | International contact names, phones and addresses in GAT-27 | Contacts portion tested through the UI, HTTP, MCP and Flow. The cross-product scenario is tracked in [#23](https://github.com/dream-num/open-workspace/issues/23). |

The supported fields, provider boundaries and event semantics are in [DESIGN.md](DESIGN.md). See [PLAN.md](PLAN.md) for the checks.
