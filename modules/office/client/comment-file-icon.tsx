import { ProductIcon } from "@open-workspace/client-core/shell";
import { Folder, FolderKanban } from "@open-workspace/client-core/ui/icons";
import { uploadIcon } from "@open-workspace/client-core/uploads";

/** Match Drive's original-file marks, including when a product can edit a copy of an upload. */
export function CommentFileIcon({ file, size = 16 }: { file: { kind: string; name: string; mediaType?: string }; size?: number }) {
  if (file.kind === "upload") {
    const Icon = uploadIcon(file);
    return <Icon size={size} aria-hidden/>;
  }
  if (file.kind === "project" || file.kind === "folder") {
    const Icon = file.kind === "project" ? FolderKanban : Folder;
    return <Icon size={size} filled aria-hidden/>;
  }
  return <ProductIcon kind={file.kind} size={size}/>;
}
