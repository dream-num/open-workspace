import { useEffect, useMemo, useRef, useState } from "react";
import { useOfficePreview } from "@open-workspace/client-core/editor/office-preview";
import { useT } from "@open-workspace/client-core/i18n";
import type { Kind, WorkspaceFile } from "@open-workspace/client-core/model";
import { download, errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PreviewMedia } from "@open-workspace/client-core/ui/PreviewMedia";
import { Download, X } from "@open-workspace/client-core/ui/icons";
import { editorsFor, isOfficePreviewable, viewerFor } from "@open-workspace/client-core/uploads";
import type { MailAttachment } from "@open-workspace/mail-contracts";
import { blobOf, mailApi } from "./api";
import { MessagePreview } from "./Reading";

const TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

export type AttachmentTarget = { mailbox: string; message: string; file: MailAttachment; opener?: HTMLElement; read?: () => Promise<Blob> };

function OfficeAttachment({ file, blob, kind }: { file: WorkspaceFile; blob: Blob; kind: Kind }) {
  const t = useT();
  const { hostRef, state, errorDetail } = useOfficePreview(file, blob, kind, t("mail.files.noPreview"));
  return <><div ref={hostRef} className="ml-office-host" data-state={state} hidden={state === "error"}/>
    {state === "loading" && <LoadingBar placement="overlay" label={t("mail.web.loading")}/>}
    {state === "error" && <p role="alert">{errorDetail || t("mail.files.noPreview")}</p>}</>;
}

export async function attachmentBlob({ mailbox, message, file }: AttachmentTarget): Promise<Blob> {
  const answer = await mailApi.attachment(mailbox, message, file);
  const blob = blobOf(answer.content, answer.type);
  if (file.name.toLowerCase().endsWith(".pdf") && blob.type.split(";")[0] !== "application/pdf"
    && (await blob.slice(0, 5).text()) === "%PDF-") return blob.slice(0, blob.size, "application/pdf");
  return blob;
}

/** A user-initiated read of this specific message and file. Revoke its object URL as soon as the consumer closes. */
export function useAttachment(target: AttachmentTarget) {
  const [loaded, setLoaded] = useState<{ blob: Blob; url: string; type: string }>();
  const [error, setError] = useState("");
  const { mailbox, message, file, read } = target;
  useEffect(() => {
    let active = true, url: string | undefined;
    setLoaded(undefined); setError("");
    void (read ? read() : attachmentBlob(target)).then(blob => {
      if (!active) return;
      url = URL.createObjectURL(blob);
      setLoaded({ blob, url, type: blob.type });
    }).catch(failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [mailbox, message, file.blobId, file.name, read]);
  return { loaded, error };
}

function FileDialog({ target, close }: { target: AttachmentTarget; close(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const { loaded, error } = useAttachment(target);
  const { file } = target;
  const info = useMemo<WorkspaceFile>(() => ({
    id: JSON.stringify([target.mailbox, target.message, file.blobId]), kind: "upload", name: file.name, mediaType: file.type,
    parentId: null, createdAt: 0, modifiedAt: 0,
  }), [target.mailbox, target.message, file.blobId, file.name, file.type]);
  const viewer = viewerFor(info), office = isOfficePreviewable(info) ? editorsFor(info)[0] : undefined;
  const [text, setText] = useState<string | null>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);
  useEffect(() => {
    let active = true;
    if (loaded && (viewer === "text" || viewer === "markdown")) {
      setText(undefined);
      void loaded.blob.slice(0, TEXT_PREVIEW_BYTES).text().then(value => {
        if (active) setText(value);
      }, () => { if (active) setText(null); });
    }
    return () => { active = false; };
  }, [loaded, viewer]);
  return <dialog ref={dialog} className="ml-file-dialog" aria-label={file.name} onCancel={close}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="ml-file-dialog-inner">
      <header><strong>{file.name}</strong>
        <button className="ml-round" disabled={!loaded} onClick={() => loaded && download(loaded.blob, file.name)} aria-label={t("mail.web.download", { name: file.name })} title={t("mail.web.download", { name: file.name })}><Download size={20}/></button>
        <button className="ml-round" onClick={close} aria-label={t("mail.read.close")} title={t("mail.read.close")}><X size={20}/></button></header>
      <div className="ml-file-stage">
        {error || failed || text === null ? <p role="alert">{error || t("mail.files.noPreview")}</p>
          : !loaded || ((viewer === "text" || viewer === "markdown") && text === undefined) ? <LoadingBar placement="overlay" label={t("mail.web.loading")}/>
          : office ? <OfficeAttachment file={info} blob={loaded.blob} kind={office}/>
          : viewer === "image" || viewer === "video" || viewer === "audio" || (viewer === "pdf" && loaded.type.toLowerCase().split(";")[0] === "application/pdf")
            ? <PreviewMedia kind={viewer} src={loaded.url} name={file.name} onError={() => setFailed(true)}/>
          : viewer === "text" || viewer === "markdown" ? <article className="ml-file-text"><pre>{text}</pre>{loaded.blob.size > TEXT_PREVIEW_BYTES && <p>{t("mail.files.textTruncated")}</p>}</article>
          : <p>{t("mail.files.noPreview")}</p>}
      </div>
    </div>
  </dialog>;
}

export default function AttachmentPreview({ target, close }: { target: AttachmentTarget; close(): void }) {
  const { file, mailbox, message } = target;
  const dismiss = () => {
    close();
    requestAnimationFrame(() => { if (target.opener?.isConnected) target.opener.focus({ preventScroll: true }); });
  };
  if (["message/rfc822", "application/vnd.ms-outlook"].includes(file.type.toLowerCase()) || /\.(eml|msg)$/i.test(file.name))
    return <MessagePreview mailbox={mailbox} message={message} attachment={file.blobId} name={file.name} onClose={dismiss}/>;
  return <FileDialog target={target} close={dismiss}/>;
}
