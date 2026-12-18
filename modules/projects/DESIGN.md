# Projects design

## A project can have zero or many approvals

The project is the durable context around a business objective. The dashboard offers stable views without imposing a sequence. A project can start before the participants, scope, deadlines and approval route are known. A previous project provides a checklist. Each old resource still requires access and the new team selects the references to use. Copying a workflow creates a disabled draft for review in Studio.

The [service](server/project-service.ts) reads direct participation, live resource grants and any applicable reporting relationship through the workspace authorization and organization ports. Administration is a grant. The owner can transfer ownership to a participant. Transferring ownership or adding a group never transfers a third party's files. Archived projects keep their sharing controls. Sharing with the whole organization grants viewer access. Editing a shared project is independent of approving a request.

## Overview

The page resolves task and approval bindings through their source capabilities. The task groups use unique readable task ids across the whole project. They include undated tasks, omit dismissed tasks and use the overdue flag supplied by Tasks. Upcoming meetings and calendar occurrences keep their separate 30-day window. A failed read indicates partial coverage. A file cover opens the same version as the material action. A stale pin uses a type icon so the current thumbnail cannot be mistaken for an older version.

The conversation panel opens the first readable linked group or space. Chat checks each viewer's timeline access and accepts a post only under the expected actor and workspace. Direct and personal conversations have no inline preview. Removed, unavailable and expiring messages are omitted. The panel re-reads on Chat events and does not acknowledge reads, copy messages into project storage or grant access. A retry of the same draft reuses the same Chat message id.

## Revision identity and retention

[The project store](../../platform/database/src/project-store.ts) retains the established project and participant rows on both databases. Migration 862 copies existing bindings with stable identifiers and adds responsibility notes and revision-specific uniqueness. Migration 863 updates hold and grant references and introduces a private [material store](../../platform/database/src/projects.ts). The original SQL names in published migrations have historical significance. There is one runtime project repository.

[File preservation](server/materials.ts) checks source read and export rights, resolves the native revision or current content revision, includes embedded parts and computes a digest over the preserved body. A failed preservation aborts the link. The server checks the body's integrity and its association with the requested project, file and revision on retrieval. Source deletion cannot cascade into the retained copy. Removing permissions, deleting a source or withdrawing a message can make an existing copy unavailable through the ordinary project view. A legal hold governs retention and gives no right to open an otherwise restricted source.

[Communication](server/communication.ts) binds a selected Chat message, mail passage or document comment. Saved text and the locator are private. A digest identifies the selection in the binding. Reading it requires both project access and current access to the source. Resource events do not carry conversation text. Private communication is excluded from automatic report assembly. The selection carries neither attachments nor an implicit grant to the surrounding conversation.

An unlink or permanent delete checks retention and holds. Reports and linked approvals protect retained references at the project level. Approval submission validates explicit attachments against accessible project revisions and Drive versions before submission. Empty attachment selections stay empty. A link to an earlier request preserves the earlier request's own permissions.

## Time and audit

Calendar records local schedule changes through the optional bitemporal knowledge port. Calendar's recorded update time is the default effective time. A later change cannot establish the date of an earlier verbal agreement. Only an explicit dated source can support that claim. Each recorded value holds schedule data and a native revision. General search excludes private schedule history. The Projects view resolves events under current permissions and displays the schedule known at the selected time. Missing versions are shown as gaps. Neither Calendar nor Projects requires manual baselines.

The project version counter detects stale writes. It is unrelated to a calendar revision, Office revision or report artifact. Archive manifests are filtered again when read. They are never an access grant.

For comparisons, Projects reads retained material through its own access checks and calls the file kind's comparison component. The provider reads other revisions with the viewer's current credentials. The [Office viewer](../office/client/comparison/README.md) also serves agent reviews. Projects does not import the SDK.

## Reminders and reports

Date reminders use the existing task queue. The worker looks up the saved reminder, checks that the project is active and the creator still has access, and uses the reminder ID to deduplicate notifications. File reminders require a linked file that the caller can read. Evaluating reminders is scoped to one project. Only a reminder explicitly attached to a business record may bring its review forward.

The shared advisor sends the model the project's own summary, roles, deadline and finding count. A report can use additional sources that its author can read. Review its contents before sharing the generated document. Report discovery checks access to the project and the output file or site. The project only lists citations that match a currently readable binding and revision. The generation prompt is visible only to its author.
