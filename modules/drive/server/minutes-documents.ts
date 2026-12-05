import type { MinutesDocumentRequest } from "@open-workspace/core/call-artifacts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Caller, Documents, MinutesDocuments } from "@open-workspace/server-core/documents";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { DriveQuotaCheck } from "./storage-quota.ts";
import type { FilesRepository } from "./repository.ts";

export function minutesDocuments(repository: FilesRepository, documentsOf: (store: FilesRepository) => Documents, authorization?: Authorization, checkQuota?: DriveQuotaCheck): MinutesDocuments {
  async function find(store: FilesRepository, caller: Caller, source: MinutesDocumentRequest) {
    const file = await store.minutesDocument(caller.workspace, caller.user, source.summary, source.expectedRevision);
    if (!file) return { created: false };
    const path = await store.catalog(caller.workspace, [file]);
    const entry = path.find(item => item.id === file);
    if (!entry || (entry.kind !== "smartdoc" && entry.kind !== "doc") || !path.some(item => item.parentId === null)
      || path.some(item => item.owner !== caller.user || item.source || item.trashedAt || item.driveId || item.kind === "project")
      || !await documentsOf(store).allowed(caller, file, "read")) return { created: true };
    return { created: true, file };
  }
  return {
    find: (caller, source) => find(repository, caller, source),
    async publish(caller, source, file, verifySource) {
      const read = authorization?.withTransactionReads?.bind(authorization);
      if (!caller.context || caller.context.workspace !== caller.workspace || caller.context.actor.kind !== "person" || caller.context.actor.id !== caller.user) {
        throw new WorkspaceError("forbidden", "Choose an existing personal workspace for the document.");
      }
      if (!repository.minutesDocumentTransaction || !read) throw new WorkspaceError("unavailable", "The source cannot be verified during document creation.");
      const snapshotBytes = Buffer.byteLength(JSON.stringify(file.snapshot), "utf8");
      if (snapshotBytes > 0) await checkQuota?.(caller, { parentId: null }, snapshotBytes, "write");
      return repository.minutesDocumentTransaction(store => read(async () => {
        await verifySource();
        const prior = await find(store, caller, source);
        if (prior.file) return prior.file;
        if (prior.created) throw new WorkspaceError("not_found", "The previous document is unavailable.");
        if ((await store.taken([file.id])).length) throw new WorkspaceError("conflict", "The new document ID was already taken.");
        await documentsOf(store).create(caller, { id: file.id, kind: "smartdoc", name: file.name, parentId: null }, file);
        await store.rememberMinutesDocument(caller.workspace, caller.user, source.summary, source.expectedRevision, file.id);
        return file.id;
      }));
    },
  };
}
