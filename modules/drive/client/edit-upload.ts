import { kindById } from "@open-workspace/client-core/apps";
import type { Kind, WorkspaceFile } from "@open-workspace/client-core/model";
import { createFromUpload } from "@open-workspace/client-core/storage";

/** Makes a file of `kind` from an upload, which stays as it is: by the kind's own means, which may refuse it, or with the upload's bytes for its editor to convert. */
export const editUpload = async (upload: WorkspaceFile, kind: Kind, name: string) =>
  await kindById(kind)?.fromUpload?.(upload, name) ?? createFromUpload(upload.id, kind, name);
