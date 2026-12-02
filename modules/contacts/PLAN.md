# Contacts implementation plan

## P1 and the Contacts portion of G7

| Check | Where it runs |
| --- | --- |
| Create an outside contact without admission or inherited permissions. Look up names and supplied readings, structured phones and postal addresses, and birthdays with an optional year. | [HTTP and MCP on SQLite and PostgreSQL](../../apps/api/src/personal-contacts.test.ts) |
| Register personal actions and event starters. A real Flow reads its owner's new contact; a colleague's Flow receives no run. The same person in another organization has a separate book. | [Assembled workspace](../../apps/api/src/personal-contacts.test.ts) |
| Preserve provider UIDs during a merge, skip a repeated import, reject an invalid import atomically and reject a stale edit. | [Both database adapters](../../apps/api/src/personal-contacts.test.ts) |
| Create, edit, search by reading, import a vCard, inspect a duplicate, merge and delete through the page. Verify desktop and phone layouts. | [Chromium](../../tests/contacts.spec.ts) |
| Keep the whole name, the original phone and the address as written, across scripts. | [Normalization tests](server/structures.test.ts) |

The cross-product GAT-27 and the remaining provider work are tracked in [#23](https://github.com/dream-num/open-workspace/issues/23).
