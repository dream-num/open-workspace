# Web client

The default client: one composition of client packages.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W10, in the [roadmap](../../docs/roadmap.md) |
| Requirements | MOD-01, MOD-02 |
| Read first | [The default client](../../docs/ui/README.md) |
| Depends on | Client packages |
| Today | `apps/web/src/main.tsx`, `index.html`, and `apps/web/src/apps/`: `modules.ts`, the installed apps, written by `pnpm modules` from each app's package.json, and `index.ts`, which installs them. The portal opens the picker and the Office editor directly, with the host’s origin-bound session. |

## Owns

- Which apps are installed; the build and its size budget

## Offers to others

- The page

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes an entry point that only puts packages together | done |
| W10 | The embedded picker and editor as entries of their own | done. Implemented in [#179](https://github.com/dream-num/open-workspace/pull/179); compared with Google Picker and Google Docs' embedded modes on 2026-11-24 ([drive.md](../../docs/ui/drive.md#embedded-picker), [editor.md](../../docs/ui/editor.md#embedded)) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No business logic
- Installs the interface pack; the default one follows Google Workspace's layout, with its measures in `docs/ui/`
