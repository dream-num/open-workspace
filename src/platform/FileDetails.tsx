import { Fragment, useEffect, useRef } from "react";
import { describe } from "./apps";
import { useLocale, useT } from "./i18n";
import { ancestry, formatBytes, type WorkspaceFile } from "./model";
import { extension, viewerFor } from "./uploads";

/** Sizes from a gigabyte up are given in GB, as storage is; smaller ones as `formatBytes` gives them. */
export const formatSize = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : formatBytes(bytes);

/** "PNG image" for an uploaded picture, the product's file name otherwise. */
export function typeLabel(file: WorkspaceFile, t: (text: string) => string) {
  if (file.kind !== "upload") return t(describe(file.kind).label);
  const suffix = extension(file.name).toUpperCase();
  const viewer = viewerFor(file);
  const noun = viewer === "image" ? "image" : viewer === "video" ? "video" : viewer === "audio" ? "audio" : "file";
  return suffix ? `${suffix} ${t(noun)}` : t("File");
}

/** What the workspace knows about one file, as the reference product lists it under "File information". */
export function DetailsDialog({ file, files, onClose }: { file: WorkspaceFile; files: WorkspaceFile[]; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const when = (time?: number) => time ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time) : "—";
  const path = ancestry(files, file);
  const root = path[0]?.kind === "project" ? [] : [t("My files")];
  const rows: [string, string][] = [
    ["Type", typeLabel(file, t)],
    ...(file.kind === "upload" ? [["Size", formatSize(file.size ?? 0)] as [string, string]] : []),
    ["Location", [...root, ...path.map((parent) => parent.name)].join(" / ")],
    ["Owner", t("me")],
    ["Modified", when(file.modifiedAt)], ["Opened", when(file.openedAt)], ["Created", when(file.createdAt)],
  ];
  return <dialog ref={dialog} className="app-dialog dr-details" onCancel={onClose} onClose={onClose} aria-labelledby="dr-details-title">
    <h2 id="dr-details-title">{file.name}</h2>
    <dl>{rows.map(([label, value]) => <Fragment key={label}><dt>{t(label)}</dt><dd>{value}</dd></Fragment>)}</dl>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("Close")}</button></div>
  </dialog>;
}

