# Collaboration process

Document sessions, the order of changes, and their persistence.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W8, N4, N5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | DOC-02, DOC-04, DOC-06 |
| Read first | [Architecture, section 10](../../docs/architecture.md#10-documents-and-collaboration) |
| Depends on | `modules/office`, `modules/authorization` |
| Today | The Univer Server SDK's collaboration endpoint is mounted in the one process and the editors do not use it. N5: `open-workspace start --roles collab` runs it in a process of its own, from the same package and with the same modules; that process answers only collaboration's requests (`/universer-api/`), a process that runs `api` without `collab` refuses them, and the gateway sends the requests of one unit to one `collab` process by consistent hashing on its id. N4: on machines that share a bus (`WORKSPACE_BUS`), every process gives the Univer Server SDK's endpoint the SDK's pub/sub and a session-ticket store on that bus (`modules/office/server/cluster.ts`), so a ticket handed out by one machine opens a session on any; the SDK takes the pub/sub only with a Univer license for several nodes, and with the development license, which is for one node, runs without it, as Admin › Apps › Office import and export and the start notes say. The editors name the unit in their ticket and WebSocket, so the gateway hashes the whole session to the unit's process. While the bus is down a new session is refused with the bus's retryable 503 (CL-06); a process that stops ends its sessions first, and their editors reconnect elsewhere. N7: each process that serves collaboration reports its rooms to Prometheus (`apps/api/src/metrics.ts`): the documents with an editor connected, the editors in each, the changes kept per second by outcome and how long the database took to keep each, the persistence lag ([operations guide](../../docs/guides/operations.md#6-metrics-for-prometheus)). |

## Owns

- The collaboration service as a process

## Offers to others

- The collaboration protocol

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| N5 | A process of its own by role; routing by unit through the gateway and the printed configurations | in progress on `wp/n5-roles-as-processes` |
| N4 | Several `collab` processes: the SDK's pub/sub and session tickets on the bus, sessions named by unit at the gateway, refusal while the bus is down, sessions ended on stop | in progress on `wp/n4-collab-nodes`; the pub/sub across machines waits for a Univer license for several nodes |
| N7 | The rooms' metrics: rooms open, editors per room, changes per second, persistence lag | in progress on `wp/n6-n7-locks-and-metrics` |
| W8 | Runs in the one process first; a process of its own when routing by document is needed (DOC-06, P1) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Every participant is checked as themselves
