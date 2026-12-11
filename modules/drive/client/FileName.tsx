import type { ReactNode } from "react";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { UserText } from "@open-workspace/client-core/text";
import { uploadFormatLabel, uploadTone } from "@open-workspace/client-core/uploads";

const badges: Record<string, string> = {
  XLS: "legacy", DOC: "legacy", PPT: "legacy",
  XLSX: "modern", DOCX: "modern", PPTX: "modern",
  CSV: "delimited", TSV: "delimited",
};

/** Only shorten upload titles. Search, rename and download always use the stored name. */
export function fileLabel(file: WorkspaceFile) {
  const { name } = file;
  if (file.kind !== "upload") return { name };
  const format = uploadFormatLabel(file);
  // A MIME type can identify the icon without identifying a suffix in the name.
  if (!format || !name.toLowerCase().endsWith(`.${format.toLowerCase()}`)) return { name, format };
  return { name: name.slice(0, -format.length - 1) || name, format };
}

export function FileName({ file, highlight }: { file: WorkspaceFile; highlight?: (name: string) => ReactNode }) {
  const { name, format } = fileLabel(file);
  const badge = format && badges[format];
  return <>
    <strong title={file.name}><UserText>{highlight ? highlight(name) : name}</UserText></strong>
    {badge && <span className={`dr-format-badge tone-${uploadTone(file)} ${badge}`} data-testid="drive-format-badge">{format}</span>}
  </>;
}
