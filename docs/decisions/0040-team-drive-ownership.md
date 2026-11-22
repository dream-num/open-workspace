# 0040 Team Drive ownership follows the catalog ancestry

Date: 2026-11-22. Status: proposed.

## Context

Team Drives must take ownership of files moved into them, and a member who leaves must lose access without deleting any files. Existing Projects already have stable catalog IDs and parent links on both databases. Storing a second Drive ID on every file would require rewriting an entire folder subtree whenever a folder moves and keeping that value in sync with its parent.

## Decision

A project root remains the catalog entry and is the identity of the Team Drive. A file belongs to its closest project ancestor. The catalog exposes the derived `driveId` and the Drive as owner. Inside the Drive, the stored person's ID identifies the default creator grant. Migration registers each existing project's recorded owner as its first manager, including projects that were previously transferred.

A move out needs a Manager or Content manager of the source. The destination must allow adding files. On a move to the personal root the caller becomes owner. On a move to a personal folder its owner takes ownership. The move changes the parent and assigns personal ownership to the whole subtree in one catalog transaction. File IDs, content and revisions stay with the files. Direct grants are still evaluated in the new location, without the source Drive's inherited permissions.

The Drive module owns the new `drive.drive.*` events. The legacy `files` module keeps its published setting, routes, events, and files-only deployment mode. Both use the same project creation service.

### Interface name

On 2026-11-22 the owner chose Shared drives in Drive and Admin, using Google's official name in English and Simplified Chinese. The interface uses separate labels for the shared drive list and Shared with me. The catalog kind and input field are still `project`, and `#/projects` and `#/project/<id>` remain valid. The built-in catalogs use English and Simplified Chinese. The remaining locales use the normal catalog fallback.

- [Google Drive in English](https://support.google.com/a/users/answer/7212025?hl=en)
- [Google Drive in Simplified Chinese](https://support.google.com/a/users/answer/9310249?hl=zh-Hans)

## Consequences

Drive membership and settings have one source of truth at the project root. The authorization service calculates roles and policy with the ancestry of the file it sees. A Team Drive's removed-member record prevents access through older file and folder grants. The move rechecks its source and destination placement and Drive policy versions before writing. A manager can leave even when they are the last effective manager, and the same state can arise through organization membership changes. An administrator can appoint a new manager without gaining access to Drive contents.
