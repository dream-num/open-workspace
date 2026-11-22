# Office: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## T1: More tools (done)

1. Tools for presentations, smart tables and whiteboards; an export tool that puts its result in Drive: done (`office.slide.*`, `office.base.*`, `office.board.*`, `office.document.export`, with the events `office.document.changed` and `office.document.exported`)

Proves: Tool tests over HTTP and MCP (`apps/api/src/office-tools.test.ts`), and what the editors open (`tests/office-tools.spec.ts`).

Can run beside: Anything.

## T5: Heavy work under decision 0016 (done)

1. The document tools as tasks of the `documents` queue the call waits for, their answers sealed for the caller: done
2. The board's PowerPoint conversion as a task of the `exchange` queue, beside the other conversions: done
3. The headless Chromium of covers in the optional service `services/covers`, reached by `covers.serviceUrl`, with a plain page where it is not set; the end-to-end tests start it: done

Proves: `apps/api/src/office-tools.test.ts` (the queue), `apps/api/src/covers.test.ts` and `services/covers/src/server.test.ts` (covers), `tests/covers.spec.ts` and `tests/office-tools.spec.ts` against the service.

## W5c: Editors follow capabilities (done, with W8)

Needs: W5a.

1. Provide `IAuthzIoService`; disable copy, print, export, comment by capability
2. Refuse download, export and duplicate on the server

Proves: AT-05.

Can run beside: W5b.

## W8: Collaboration (done)

Needs: W5.

1. Editors connect to the collaboration service instead of saving snapshots
2. Document tools write as participants
3. Snapshots record their log position; restore after a restart

Proves: AT-08, AT-09.

## W12: Worktree stays off (done)

Needs: W6.

1. The switch, and a test that nothing shows it — done (`server/worktree.ts`, `apps/api/src/worktree.test.ts`, `tests/worktree.spec.ts`)

Proves: AT-10, AT-47.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
