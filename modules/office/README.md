# Office

The editors built on Univer, the headless Univer on the server, collaboration, and import and export.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | T1, W5, W8, W12, G6, EN1 (drafts on a conflict), EN2 (protected sheets without offline editing, proofs on the collaboration connection), in the [roadmap](../../docs/roadmap.md) |
| Requirements | DOC-01 to DOC-06, DRV-06, WT-01 to WT-04, GLB-035 to GLB-042 |
| Read first | [Architecture, section 10](../../docs/architecture.md#10-documents-and-collaboration), [Editors in the default client](../../docs/ui/editor.md), [Decision 0002](../../docs/decisions/0002-document-tools.md) |
| Depends on | `platform/*`, `modules/drive`, `modules/authorization` |
| Today | `modules/office/client/` (seven editors), `modules/office/server/exchange.ts`, `modules/office/server/collaboration.ts`, `modules/office/server/conversions.ts`, `modules/office/server/tools/`, `modules/office/server/covers/`. On a workspace server every editor works on the file's unit in the Univer Server SDK's collaboration service (`client/collaboration.ts`), with version history, comments and the person's role through the SDK's permission points; tools change sheets and documents as participants through a headless Univer; conversions are queued tasks. A page without a server saves whole snapshots. On a phone every editor but PDF registers Univer's mobile interface (`client/phone.ts`, one list per product). Comments take mentions (PE1): @ opens the workspace's people menu in the SDK's comment box (`client/mentions.tsx`), and the exchange module publishes `exchange.mention.created` for each person a comment newly mentions, with whether they can open the file, and draws mention labels from names when comments are read (`server/mentions.ts`). |

## Owns

- The seven editors and their menus
- Document tools on the headless Univer
- The collaboration service and the one write path
- Covers, import and export

## Offers to others

- `office.*` capabilities; the binding provider for sheets that `modules/sites` uses; a context provider for Copilot

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | Editors, import and export, covers, tools for sheets and documents | done |
| T1 | Tools for presentations, smart tables and whiteboards; an export tool | planned |
| W5c | Editors follow the file's capabilities through the SDK's permission points (AT-05) | done, with W8 |
| W8 | Editors and tools write through collaboration; restore after restart (AT-08, AT-09) | done |
| W12 | Worktree stays off (AT-10, AT-47) | planned |
| PE1 | Mentions in comments: the workspace's @ menu in the SDK's comment box, the person written as the SDK's mention range, the author told before sending when the person cannot open the file; `exchange.mention.created` once per person and comment; labels drawn from names as comments are read ([decision 0048](../../docs/decisions/0048-directory-reads-access-as-nobody.md)) | done (PAT-04 to PAT-06) |
| G6 | Document locale settings (content language, calculation locale and time zone, date system); Univer's `locale`, `region` and `direction` from the context; CSV import with a preview; the export context (GAT-19 to GAT-22); the calculation time zone and right-to-left content on the Univer release that brings them | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The Univer SDK appears only here, at one exact public version
- Univer's own interface is left as it is
- A menu entry is Available, Disabled with the reason, or Absent, by `docs/ui/README.md`
- The server runs no code a client sends
