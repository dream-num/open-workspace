import { useEffect, useState } from "react";
import { useT } from "../i18n";
import type { WorkspaceFile } from "../model";
import { extractWorkspaceLinks, isDriveFileCardType } from "../resource-links";
import { filePath, ProductIcon } from "../shell";
import { fileAsNow } from "../storage";
import { UserText } from "../text";

/** A file card resolves its label as the current reader, including when the link came from someone else's message. */
function FileCard({ id }: { id: string }) {
  const t = useT();
  const [file, setFile] = useState<WorkspaceFile | null>();
  useEffect(() => {
    let active = true;
    fileAsNow(id).then((file) => { if (active) setFile(file); }, () => { if (active) setFile(null); });
    return () => { active = false; };
  }, [id]);
  if (file === undefined) return null;
  if (!file) return <span>{t("workspace.resourceCard.restricted")}</span>;
  return <a className="ow-rc ow-rc-head" href={filePath(file)}><ProductIcon kind={file.kind} size={24}/><UserText>{file.name}</UserText></a>;
}

export function DriveLinkCards({ text = "", files = [] }: { text?: string; files?: readonly string[] }) {
  const links = extractWorkspaceLinks(text, { limit: 20 }).filter(({ ref }) => isDriveFileCardType(ref.type));
  return <>{[...new Set([...files, ...links.map(({ ref }) => ref.id)])].map((id) => <FileCard key={id} id={id}/>)}</>;
}
