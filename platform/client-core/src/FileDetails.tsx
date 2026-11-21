import { Fragment } from "react";
import { describe } from "./apps";
import { useLocale, useT } from "./i18n";
import { ancestry, formatBytes, type WorkspaceFile } from "./model";
import { Modal } from "./shell";
import { extension, viewerFor } from "./uploads";

/** Sizes from a gigabyte up are given in GB, as storage is; smaller ones as `formatBytes` gives them. */
export const formatSize = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : formatBytes(bytes);

/** "PNG image" for an uploaded picture, the product's file name otherwise. */
export function typeLabel(file: WorkspaceFile, t: (id: string, params?: Record<string, string>) => string) {
  if (file.kind !== "upload") return describe(file.kind).label;
  const suffix = extension(file.name).toUpperCase();
  const viewer = viewerFor(file);
  const id = viewer === "image" ? "workspace.upload.image" : viewer === "video" ? "workspace.upload.video" : viewer === "audio" ? "workspace.upload.audio" : "workspace.upload.file";
  return suffix ? t(id, { type: suffix }) : t("workspace.file");
}

/** What the workspace knows about one file, as the reference product lists it under "File information". */
export function DetailsDialog({ file, files, onClose }: { file: WorkspaceFile; files: WorkspaceFile[]; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const when = (time?: number) => time ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time) : "—";
  const path = ancestry(files, file);
  const root = path[0]?.kind === "project" ? [] : [t("workspace.myFiles")];
  const rows: [string, string][] = [
    ["workspace.details.type", typeLabel(file, t)],
    ...(file.kind === "upload" ? [["workspace.details.size", formatSize(file.size ?? 0)] as [string, string]] : []),
    ["workspace.details.location", [...root, ...path.map((parent) => parent.name)].join(" / ")],
    ["workspace.details.owner", t("workspace.me")],
    ["workspace.details.modified", when(file.modifiedAt)], ["workspace.details.opened", when(file.openedAt)], ["workspace.details.created", when(file.createdAt)],
  ];
  return <Modal className="dr-details" labelledBy="dr-details-title" onClose={onClose}>
    <h2 id="dr-details-title">{file.name}</h2>
    <dl>{rows.map(([label, value]) => <Fragment key={label}><dt>{t(label)}</dt><dd>{value}</dd></Fragment>)}</dl>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Modal>;
}

