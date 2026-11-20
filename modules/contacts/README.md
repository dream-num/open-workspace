# Contacts

People one can reach, kept apart from the members of the organization.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, G7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-06, COM-08, GLB-039, GLB-049 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Contacts, measured](../../docs/ui/contacts.md) |
| Depends on | `platform/*`, `modules/authorization` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. |

## Owns

- The contacts contract and a first provider

## Offers to others

- `contacts.*` capabilities

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | Lookup, upkeep, duplicates, where an entry came from | planned |
| G7 | Names, phone numbers and addresses in international structures (GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Being in the contacts does not make someone a member or let them sign in
