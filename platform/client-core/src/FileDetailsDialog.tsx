import { Fragment, type ReactNode } from "react";
import { formatSize, typeLabel } from "./FileDetails";
import { useLocale, useT } from "./i18n";
import { ancestry, displayDate, type WorkspaceFile } from "./model";
import { Modal } from "./shell";
import { UserText } from "./text";

export interface DetailsDialogProps { file: WorkspaceFile; files: WorkspaceFile[]; onClose: () => void; children?: ReactNode }

/** What the workspace knows about one file, as the reference product lists it under "File information". */
export default function FileDetailsDialog({ file, files, onClose, children }: DetailsDialogProps) {
  const t = useT();
  const locale = useLocale();
  const when = (time?: number) => time ? displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" }) : "—";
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
    <h2 id="dr-details-title"><UserText>{file.name}</UserText></h2>
    <dl>{rows.map(([label, value]) => <Fragment key={label}><dt>{t(label)}</dt><dd>{value}</dd></Fragment>)}</dl>
    {children}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Modal>;
}
