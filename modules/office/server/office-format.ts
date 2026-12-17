export function officeFormatFor(name: string, mediaType?: string) {
  const ext = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (ext === "xlsx") return "xlsx";
  if (ext === "xls") return "xls";
  if (ext === "csv") return "csv";
  if (ext === "tsv") return "tsv";
  if (ext === "docx") return "docx";
  if (ext === "doc") return "doc";
  if (ext === "pptx") return "pptx";
  if (ext === "ppt") return "ppt";
  const mime = mediaType?.split(";")[0]?.trim().toLowerCase();
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (mime === "application/vnd.ms-excel") return "xls";
  if (mime === "text/csv") return "csv";
  if (mime === "text/tab-separated-values") return "tsv";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (mime === "application/msword") return "doc";
  if (mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") return "pptx";
  if (mime === "application/vnd.ms-powerpoint") return "ppt";
  return undefined;
}
