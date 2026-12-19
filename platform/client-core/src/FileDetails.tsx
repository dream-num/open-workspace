import { lazy, Suspense } from "react";
import { LoadingBar } from "./ui/LoadingBar";
import { describe } from "./apps";
import type { DetailsDialogProps } from "./FileDetailsDialog";
import { formatBytes, type WorkspaceFile } from "./model";
import { extension, uploadFormatLabel, viewerFor } from "./uploads";

/** Sizes from a gigabyte up are given in GB, as storage is; smaller ones as `formatBytes` gives them. */
export const formatSize = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : formatBytes(bytes);

/** "PNG image" for an uploaded picture, the product's file name otherwise. */
export function typeLabel(file: WorkspaceFile, t: (id: string, params?: Record<string, string>) => string) {
  if (file.kind !== "upload") return describe(file.kind).label;
  const suffix = uploadFormatLabel(file) ?? extension(file.name).toUpperCase();
  const viewer = viewerFor(file);
  const id = viewer === "image" ? "workspace.upload.image" : viewer === "video" ? "workspace.upload.video" : viewer === "audio" ? "workspace.upload.audio" : "workspace.upload.file";
  return suffix ? t(id, { type: suffix }) : t("workspace.file");
}

const FileDetailsDialog = lazy(() => import("./FileDetailsDialog"));

/** File information is loaded when opened. The file lists only need the labels and sizes above. */
export function DetailsDialog(props: DetailsDialogProps) {
  return <Suspense fallback={<LoadingBar placement="dialog"/>}><FileDetailsDialog {...props}/></Suspense>;
}

