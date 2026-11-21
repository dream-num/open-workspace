# Media editors

An image editor and a video editor, as ordinary apps that make files.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | EXT-04, DRV-05 |
| Read first | [Guide: adding apps](../../docs/guides/extending.md), [Decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) |
| Depends on | `platform/*`, `modules/drive`, `engines/` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started. |

## Owns

- The two editors in the editor shell
- Transcoding and export on the worker, in a Rust engine

## Offers to others

- Two resource types with their openers

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | The image editor on uploaded pictures; the video editor; a media engine on the worker | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An upload is not changed in place: editing makes a file next to it
