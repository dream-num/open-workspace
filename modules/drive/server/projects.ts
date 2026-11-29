import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError, type WorkspaceFile } from "@open-workspace/core/files";
import type { Caller } from "@open-workspace/server-core/documents";
import { token } from "@open-workspace/server-core/module";
import type { FilesRepository } from "./repository.ts";

/** Team Drive capabilities and the existing file routes make projects through the same transaction. */
export const CREATE_TEAM_DRIVE = token<(caller: Caller, name: string) => Promise<WorkspaceFile>>(
  "drive.create-project", "creation of a shared drive in the file catalog",
);

export type PutNewFile = ReturnType<typeof fileWriter>;

/** The existing project entry and its first manager become visible together. */
export function fileWriter(allowSharedDrives: (caller: Caller) => Promise<boolean>) {
  return async function putNewFile(store: FilesRepository, caller: Caller, entry: WorkspaceFile) {
    const { workspace, user } = caller;
    if (entry.kind === "project") {
      if (entry.parentId !== null) throw new CatalogError("A shared drive stays at the top level.");
      if (caller.context?.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot create shared drives.");
      if (!await allowSharedDrives(caller)) throw new WorkspaceError("forbidden", "Your organization has turned off shared drive creation.");
    }
    await store.put(workspace, user, entry);
    if (entry.kind === "project") await store.createTeamDrive(workspace, entry.id, user);
  };
}
