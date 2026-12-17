import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { isContainer, type WorkspaceFile } from "@open-workspace/client-core/model";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { TextArea } from "@open-workspace/client-core/ui/TextArea";
import { UserText } from "@open-workspace/client-core/text";
import type { NotificationView } from "@open-workspace/core/notification";

interface Thread {
  threadId: string;
  resolved: boolean;
  canComment?: boolean;
  comments: { commentId: string; text: string }[];
}

export default function DriveActions({ entry, onRead }: { entry: NotificationView; onRead(): void }) {
  const t = useT();
  const [file, setFile] = useState<WorkspaceFile | null>();
  const [thread, setThread] = useState<Thread>();
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = entry.resource?.type === FILE_RESOURCE_TYPE ? entry.resource.id : undefined;
  const commentId = new URLSearchParams(entry.link?.split("?")[1]).get("commentId");
  useEffect(() => {
    if (!id) return;
    let live = true;
    void fileAsNow(id).then(item => { if (live) setFile(item); }, () => { if (live) setFile(null); });
    return () => { live = false; };
  }, [id]);
  useEffect(() => {
    if (!id || !commentId) return;
    let live = true;
    void callCapability<{ canComment?: boolean; threads: Thread[] }>("office.comment.list", { id, commentId })
      .then(page => {
        if (live && page.threads[0]) setThread({ ...page.threads[0], canComment: page.canComment });
      }, () => { if (live) setThread(undefined); });
    return () => { live = false; };
  }, [id, commentId]);
  if (!id || !entry.link || entry.decision || !file) return null;
  const folder = isContainer(file.kind);
  async function send(resolve: boolean) {
    if (!thread || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const target = { id, threadId: thread.threadId };
      if (resolve) {
        await callCapability("office.comment.resolve", target);
        setThread({ ...thread, resolved: true });
      } else {
        await callCapability("office.comment.reply", { ...target, text: draft?.trim(), replyToCommentId: commentId });
        setSent(true);
      }
      onRead();
      setDraft(undefined);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  return <div className="nt-stream-actions">
    <Button href={entry.link} variant="outlined" onClick={onRead} {...(!folder && { target: "_blank", rel: "noopener noreferrer" })}
      title={t(folder ? "drive.open" : "drive.feed.open")}>
      <ProductIcon kind={file.kind} size={20}/><UserText>{file.name}</UserText>
    </Button>
    {thread && <>
      <p><UserText>{thread.comments.find(item => item.commentId === commentId)?.text ?? ""}</UserText></p>
      {thread.resolved ? <span>{t("drive.feed.resolved")}</span> : !thread.canComment ? null : draft === undefined ? <>
        <Button size="sm" disabled={busy} onClick={() => { setDraft(""); setSent(false); }}>{t("drive.feed.reply")}</Button>
        <Button size="sm" disabled={busy} onClick={() => void send(true)}>{t("drive.feed.resolve")}</Button>
      </> : <>
        <TextArea autoFocus aria-label={t("drive.feed.reply")} value={draft} maxLength={10000} disabled={busy} onChange={event => setDraft(event.target.value)}/>
        <Button size="sm" disabled={busy || !draft.trim()} onClick={() => void send(false)}>{t("drive.feed.reply")}</Button>
        <Button size="sm" disabled={busy} onClick={() => setDraft(undefined)}>{t("drive.feed.cancel")}</Button>
      </>}
    </>}
    {sent && <span role="status">{t("drive.feed.sent")}</span>}
    {failed && <p role="alert">{t("drive.feed.error")}</p>}
  </div>;
}
