import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { describe } from "@open-workspace/client-core/apps";
import { Cover, hasCover } from "@open-workspace/client-core/covers";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { FileType } from "@open-workspace/client-core/ui/icons";
import { uploadIcon, uploadTone, viewerFor } from "@open-workspace/client-core/uploads";
import type { MailAttachment, MailCard, MailSummary } from "@open-workspace/mail-contracts";
import { attachmentBlob, useAttachment, type AttachmentTarget } from "./AttachmentPreview";
import { cardIcon } from "./cards";

type RowFile = { kind: "attachment"; file: MailAttachment } | { kind: "card"; card: MailCard };
type Hover = { item: RowFile; anchor: HTMLElement; read?: () => Promise<Blob> };
const keyOf = (item: RowFile) => item.kind === "attachment" ? "a:" + item.file.blobId : "c:" + item.card.file;

function AttachmentCover({ target }: { target: AttachmentTarget }) {
  const { loaded, error } = useAttachment(target);
  if (!loaded) return error ? null : <LoadingBar/>;
  return loaded.type.split(";")[0].toLowerCase() === "application/pdf"
    ? <iframe tabIndex={-1} title={target.file.name} src={loaded.url + "#page=1&toolbar=0&navpanes=0&view=Fit"}/>
    : <img src={loaded.url} alt=""/>;
}

function DriveCover({ id }: { id: string }) {
  const [file, setFile] = useState<WorkspaceFile | null>();
  useEffect(() => {
    let active = true;
    const refresh = () => void fileAsNow(id).then(found => { if (active) setFile(found); }, () => { if (active) setFile(null); });
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => { active = false; clearInterval(timer); };
  }, [id]);
  if (file === undefined) return <LoadingBar/>;
  return file && hasCover(file) ? <Cover file={file}>{null}</Cover> : null;
}

export function ListFiles({ message, mailbox, onPreview }: { message: MailSummary; mailbox: string; onPreview(target: AttachmentTarget): void }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false), [hover, setHover] = useState<Hover>();
  const timer = useRef(0);
  const items: RowFile[] = [
    ...(message.attachments ?? []).map(file => ({ kind: "attachment" as const, file })),
    ...(message.cards ?? []).filter(card => card.access === "open").map(card => ({ kind: "card" as const, card })),
  ];
  const stop = () => { clearTimeout(timer.current); setHover(undefined); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!hover) return;
    const hide = () => { clearTimeout(timer.current); setHover(undefined); };
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    window.addEventListener("keydown", escape);
    return () => { clearTimeout(timer.current); window.removeEventListener("scroll", hide, true); window.removeEventListener("resize", hide); window.removeEventListener("keydown", escape); };
  }, [hover]);
  if (!items.length) return null;
  function show(event: PointerEvent<HTMLElement> | FocusEvent<HTMLElement>, item: RowFile) {
    if ("pointerType" in event && event.pointerType === "touch") return;
    if (item.kind === "attachment") {
      const viewer = viewerFor({ name: item.file.name, mediaType: item.file.type });
      if (viewer !== "image" && viewer !== "pdf") return;
    }
    const anchor = event.currentTarget;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (item.kind === "card") { setHover({ item, anchor }); return; }
      // The cover and the click that follows can share this read, scoped to this hover only.
      const target = { mailbox, message: message.id, file: item.file };
      let pending: Promise<Blob> | undefined;
      setHover({ item, anchor, read: () => pending ??= attachmentBlob(target) });
    }, 350);
  }
  const rect = hover?.anchor.getBoundingClientRect();
  const above = rect && rect.bottom + 148 > window.innerHeight;
  return <div className="ml-row-files" role="group" aria-label={t("mail.web.attachments")}
    onKeyDown={event => { if (event.key === "Escape") stop(); }}>
    {(expanded ? items : items.slice(0, 2)).map(item => {
      const name = item.kind === "attachment" ? item.file.name : item.card.name ?? "";
      const upload = { name, mediaType: item.kind === "attachment" ? item.file.type : undefined };
      const tone = uploadTone(upload);
      const Icon = item.kind === "card" ? cardIcon(item.card.kind, name) : tone === "pdf" ? FileType : uploadIcon(upload);
      const icon = <Icon size={20} aria-hidden="true" style={item.kind === "card" && item.card.kind ? { color: describe(item.card.kind).color } : undefined}/>;
      const attrs = { className: "ml-file-pill", title: name,
        onPointerEnter: (event: PointerEvent<HTMLElement>) => show(event, item), onPointerLeave: stop,
        onFocus: (event: FocusEvent<HTMLElement>) => show(event, item), onBlur: stop };
      return item.kind === "card"
        ? <a key={keyOf(item)} {...attrs} href={item.card.link} target="_blank" rel="noopener noreferrer" onClick={stop}>{icon}<span>{name}</span></a>
        : <button key={keyOf(item)} {...attrs} type="button" data-tone={tone}
            onClick={event => { stop(); onPreview({ opener: event.currentTarget, mailbox, message: message.id, file: item.file, read: hover && keyOf(hover.item) === keyOf(item) ? hover.read : undefined }); }}>{icon}<span>{name}</span></button>;
    })}
    {items.length > 2 && <button className="ml-file-more" type="button" aria-expanded={expanded} aria-label={t(expanded ? "mail.files.fewer" : "mail.files.more", { count: items.length - 2 })}
      onClick={() => { stop(); setExpanded(value => !value); }}>{expanded ? t("mail.files.less") : "+" + (items.length - 2)}</button>}
    {hover && rect && items.some(item => keyOf(item) === keyOf(hover.item)) && createPortal(<div aria-hidden="true" className="ml-file-cover"
      style={{ left: Math.max(8, Math.min(rect.left, window.innerWidth - 204)), ...(above ? { bottom: window.innerHeight - rect.top + 5 } : { top: rect.bottom + 5 }) }}>
      {hover.item.kind === "card" ? <DriveCover key={keyOf(hover.item)} id={hover.item.card.file}/>
        : <AttachmentCover key={keyOf(hover.item)} target={{ mailbox, message: message.id, file: hover.item.file, read: hover.read }}/>}
    </div>, document.body)}
  </div>;
}
