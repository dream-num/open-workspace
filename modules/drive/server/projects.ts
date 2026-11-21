import { CatalogError, type WorkspaceFile } from "@open-workspace/core/files";
import type { Caller } from "@open-workspace/server-core/documents";
import type { FilesRepository } from "./repository.ts";

/** The existing project entry and its first manager become visible together. */
export async function putNewFile(store: FilesRepository, caller: Caller, entry: WorkspaceFile) {
  const { workspace, user } = caller;
  if (entry.kind === "project" && entry.parentId !== null) throw new CatalogError("A project stays at the top level.");
  await store.put(workspace, user, entry);
  if (entry.kind === "project") await store.createTeamDrive(workspace, entry.id, user);
}
