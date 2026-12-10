import type { ReactNode } from "react";
import { SavedFileCover } from "@open-workspace/client-core/covers";
import type { WorkspaceFile } from "@open-workspace/client-core/model";

export default function FormCover({ file, children }: { file: WorkspaceFile; children: ReactNode }) {
  return <SavedFileCover module="forms" id={file.id} protectedFile={file.protected}>{children}</SavedFileCover>;
}
