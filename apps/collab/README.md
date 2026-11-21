# Collaboration process

Document sessions, the order of changes, and their persistence.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W8, N4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | DOC-02, DOC-04, DOC-06 |
| Read first | [Architecture, section 10](../../docs/architecture.md#10-documents-and-collaboration) |
| Depends on | `modules/office`, `modules/authorization` |
| Today | The Univer Server SDK's collaboration endpoint is mounted in the one process and the editors do not use it. |

## Owns

- The collaboration service as a process

## Offers to others

- The collaboration protocol

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W8 | Runs in the one process first; a process of its own when routing by document is needed (DOC-06, P1) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Every participant is checked as themselves
