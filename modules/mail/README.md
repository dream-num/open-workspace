# Mail

A person's mail, connected to the mailbox they already have.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, G7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-02, COM-08, GLB-025, GLB-049 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Gmail, measured](../../docs/ui/mail.md) |
| Depends on | `platform/*`, `modules/authorization` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. |

## Owns

- The mail contract and a first provider

## Offers to others

- `mail.*` capabilities and events for flows

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | The contract; one provider for a supported mailbox API; system notification mail kept apart from personal mail | planned |
| G7 | A message's own date and language kept; sent and received told apart; templates per recipient (GAT-12, GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No mail server is built in P0
- Mail keeps its own meaning of access
