# 0022 The editors on the Univer Server SDK's collaboration service, with Drive's content following the unit

Date: 2026-11-21. Status: accepted.

## Context

Work package W8 moves the editors and the document tools onto one write path (DOC-02), with each participant checked as themselves (DOC-05), versions, comments, and recovery after a restart (AT-08, AT-09). The owner asked on 2026-11-21 for Univer to be applied in full: every editor on the Server SDK's collaboration, its version history and restore, its comment data source, read-only and comment-only through its permission points driven by the workspace, document tools writing as participants, import and export as queued tasks, and revocation reaching open editors within five seconds.

Before W8 Drive kept each editor's content as a whole snapshot, which lists, covers, search, downloads and the tools read. The choices were where the content lives once the SDK keeps a log, how a new file gets its template, how a change of rights reaches open editors, and how conversions are queued.

## Decision

1. **The unit is the document; Drive's content follows it.** A file's unit is made once, by the server, from Drive's content (`POST /workspace-api/files/:id/unit`); from then on every change goes through the service. After each committed change the office module writes Drive's content and preview from the unit, as a trusted participant, so everything that reads Drive keeps working unchanged. The alternative, Drive reading every file from the service, would have put the SDK behind every list and search.
2. **A template is the unit's first content.** A new file from a template is filled once by a short-lived editor in the page, as an upload is converted, and handed to the server when the unit is made. Filling it through edits after opening made a new presentation take ten changesets before it showed "Saved".
3. **The workspace answers every question the SDK asks.** `readUnitData`, joining a room and `submitChangeset` ask the documents port (edit, or comment for a change made only of comments); the editors' permission points ask the server's authorization routes, which map Univer's `UnitAction` to the workspace's actions; versions, restoring and comments are checked the same way.
4. **Rights are checked again while a document is open.** Every two seconds the service looks at everyone in an open document. When someone's rights changed, the room is told `update_permission_obj`, with the workspace as the origin, because a trusted event reaches everyone but its origin; each editor asks again for its own answer. Someone who may no longer read is evicted from the session, and the page, which asks for the file every three seconds, closes the document. Sending `should_close_conn` would have closed everyone else's as well.
5. **Conversions are the workspace's tasks.** The Exchange Service the SDK's routes call is wrapped: asking for an import or an export enqueues a task of the `exchange` queue, and its state is what the routes answer. When the task runs, the SDK's own service converts the file as the person who asked, as they are then, so its checks, among them the document's export setting, apply at that moment. The SDK's in-memory tasks alone would have had no limits, no shares between organizations, nothing a person or an administrator could see, and nothing left after a restart.

## Consequences

- `modules/office/server` gains `collaboration.ts` and `conversions.ts`; the client gains `collaboration.ts`, loaded only for an editor on a workspace server. The database layer stores the SDK's history and comments beside its collaboration tables, in both databases.
- The `Documents` port gains `allowed`, `capabilities`, `entry` and `mirror`, and `Memberships` gains `people`, for names and pictures in versions, comments and presence.
- Drive's content is a copy that trails the unit by a moment. A file opened in an editor without a server, or written by a server without the collaboration service, still saves whole snapshots.
- The service runs in the API process without pub/sub, which ties collaboration to one process until N4.
