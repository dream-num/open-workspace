import { useCallback, useEffect, useRef, useState } from "react";
import type { FUniver } from "@univerjs/core/facade";
import * as commentUi from "@univerjs/thread-comment-ui";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { EmojiPicker } from "@open-workspace/client-core/ui/EmojiPicker";
import { Paperclip, Smile, SmilePlus, X } from "@open-workspace/client-core/ui/icons";
import { uploadIcon, viewerFor } from "@open-workspace/client-core/uploads";
import { routes } from "@open-workspace/core/api";
import { OFFICE_COMMENT_REACTION_CHANGED } from "@open-workspace/core/office-mention";
import { documentRoute } from "@open-workspace/core/navigation";

/** The optional public slots on the comment SDK. Older installations keep using the default editor. */
interface ToolsProps {
  unitId: string; threadId?: string; attachments: readonly string[]; submitting: boolean;
  onAttachmentsChange(ids: string[]): void;
  insertText(text: string): Promise<boolean>;
  setPending(pending: boolean): void;
}
interface ItemProps {
  unitId: string; subUnitId: string; threadId: string; commentId: string; attachments: readonly string[]; canReply: boolean; resolved: boolean;
}
interface Reaction { emoji: string; count: number; mine: boolean }
type SetReaction = (options: Pick<ItemProps, "unitId" | "subUnitId" | "threadId" | "commentId"> & { emoji: string; active: boolean }) => Promise<{ supported: boolean }>;
type Attachment = { state: "restricted" } | { state: "available"; id: string; name: string; kind: string; mimeType?: string };
interface CommentDetails {
  commentId: string; reactions?: Reaction[]; attachments?: Attachment[];
}
interface ThreadDetails {
  supportsCommentAttachments?: boolean; supportsCommentReactions?: boolean;
  threads: { comments: CommentDetails[] }[];
}
type ReadThread = (threadId?: string, afterPending?: boolean) => Promise<ThreadDetails>;

function useThread(read: ReadThread, unit: string, thread?: string, attachments?: readonly string[]) {
  const [details, setDetails] = useState<ThreadDetails>();
  const sequence = useRef(0);
  const refresh = useCallback((afterPending = false) => {
    const request = ++sequence.current;
    return read(thread, afterPending).then((answer) => {
      if (request === sequence.current) setDetails(answer);
    }, () => { if (request === sequence.current) setDetails(undefined); });
  }, [read, thread]);
  const currentAttachments = JSON.stringify(attachments);
  useEffect(() => {
    setDetails(undefined);
    refresh();
    return () => { sequence.current++; };
  }, [refresh, currentAttachments]);
  useLiveEvents(thread ? [OFFICE_COMMENT_REACTION_CHANGED] : [], (event) => {
    const data = event.data as { threadId?: string };
    if (event.subject === unit && data.threadId === thread) void refresh(true);
  }, () => { void refresh(true); });
  useEffect(() => {
    if (!attachments?.length) return;
    const visible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", visible);
    const timer = window.setInterval(visible, 60_000);
    return () => { window.removeEventListener("focus", visible); window.clearInterval(timer); };
  }, [attachments?.length, refresh]);
  return { details, refresh };
}

function AttachmentCard({ file }: { file: Attachment }) {
  const t = useT();
  if (file.state === "restricted") return <span className="office-comment-unavailable">{t("office.comments.unavailableAttachment")}</span>;
  const media = { name: file.name, mediaType: file.mimeType };
  const Icon = uploadIcon(media);
  const viewer = file.kind === "upload" ? viewerFor(media) : undefined;
  const src = routes.fileContent(encodeURIComponent(file.id));
  return <div className="office-comment-attachment">
    {viewer === "image" && <a href={"#" + documentRoute(file.id)} target="_blank" rel="noopener"><img src={src} alt={file.name} loading="lazy"/></a>}
    {viewer === "video" && <video controls preload="metadata" src={src} aria-label={file.name}/>}
    <a href={"#" + documentRoute(file.id)} target="_blank" rel="noopener"><Icon size={16} aria-hidden/>{file.name}</a>
  </div>;
}

function ComposerTools({ tools, read }: { tools: ToolsProps; read: ReadThread }) {
  const t = useT();
  const { details } = useThread(read, tools.unitId, tools.threadId);
  const [choosing, setChoosing] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [error, setError] = useState("");
  const [names, setNames] = useState<Map<string, string>>(() => new Map());
  const trigger = useRef<HTMLButtonElement>(null);
  const attachments = tools.attachments;
  const ids = JSON.stringify(attachments);
  useEffect(() => {
    let live = true;
    void Promise.all(attachments.map(async (id) => [id, (await fileAsNow(id).catch(() => null))?.name] as const)).then((files) => {
      if (live) setNames(new Map(files.flatMap(([id, name]) => name ? [[id, name] as const] : [])));
    });
    return () => { live = false; };
  }, [ids]);
  const closePicker = () => { setChoosing(false); tools.setPending(false); };
  async function folder() {
    const doc = await fileAsNow(tools.unitId);
    if (!doc) throw new Error(t("office.comments.unavailableDocument"));
    const parent = doc.parentId && await fileAsNow(doc.parentId);
    return parent && parent.capabilities?.canCreateChild ? parent.id : null;
  }
  async function insert(value: string) {
    setEmoji(false);
    setError("");
    try {
      if (!await tools.insertText(value)) setError(t("office.comments.emojiInsertFailed"));
    } catch (cause) { setError(errorText(cause)); }
  }
  return <div className="office-comment-tools" onClick={(event) => event.stopPropagation()}>
    {attachments.length > 0 && <ul aria-label={t("office.comments.attachments")}>
      {attachments.map((id) => {
        const name = names.get(id) ?? t("office.comments.unavailableAttachment");
        return <li key={id}><Paperclip size={14} aria-hidden/>{name}
          <button type="button" disabled={tools.submitting} aria-label={t("office.comments.removeAttachment", { name })}
            onMouseDown={(event) => event.preventDefault()} onClick={() => tools.onAttachmentsChange(attachments.filter((other) => other !== id))}><X size={14}/></button></li>;
      })}
    </ul>}
    <div className="office-comment-tool-row">
      {details?.supportsCommentAttachments && <button type="button" aria-label={t("office.comments.attachFiles")} title={t("office.comments.attachFiles")}
        disabled={tools.submitting || attachments.length >= 20} onMouseDown={(event) => event.preventDefault()}
        onClick={() => { setError(""); setChoosing(true); tools.setPending(true); }}><Paperclip size={18}/></button>}
      <button type="button" ref={trigger} disabled={tools.submitting} aria-label={t("office.comments.insertEmoji")} title={t("office.comments.insertEmoji")}
        aria-haspopup="dialog" aria-expanded={emoji} onMouseDown={(event) => event.preventDefault()} onClick={() => setEmoji(!emoji)}><Smile size={18}/></button>
    </div>
    {emoji && <EmojiPicker trigger={trigger} onClose={() => setEmoji(false)} onPick={(value) => { void insert(value); }}/>}
    {choosing && <FilePicker title={t("office.comments.attachFiles")} action={t("office.comments.attach")} multiple protectedFiles already={[...attachments]} limit={20}
      uploadFolder={folder} onClose={closePicker} onPick={({ files }) => {
        tools.onAttachmentsChange([...new Set([...attachments, ...files.map((file) => file.id)])]);
        closePicker();
      }}/>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function CommentFooter({ row, read, setReaction }: { row: ItemProps; read: ReadThread; setReaction?: SetReaction }) {
  const t = useT();
  const { details, refresh } = useThread(read, row.unitId, row.threadId, row.attachments);
  const [choosing, setChoosing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const comment = details?.threads[0]?.comments.find((each) => each.commentId === row.commentId);
  const reactions = comment?.reactions ?? [];
  const attachments = comment?.attachments ?? [];
  const enabled = setReaction && details?.supportsCommentReactions && row.canReply && !row.resolved;
  async function react(emoji: string) {
    if (!enabled || saving) return;
    setChoosing(false);
    setSaving(true);
    setError("");
    try {
      const { unitId, subUnitId, threadId, commentId } = row;
      const result = await setReaction({ unitId, subUnitId, threadId, commentId, emoji, active: !reactions.some((each) => each.emoji === emoji && each.mine) });
      if (!result.supported) { setError(t("office.comments.reactionsUnavailable")); return; }
      await refresh(true);
    } catch (cause) { setError(errorText(cause)); }
    finally { setSaving(false); }
  }
  return <div className="office-comment-footer" onClick={(event) => event.stopPropagation()}>
    {attachments.length > 0 && <div className="office-comment-attachments" role="group" aria-label={t("office.comments.attachments")}>
      {attachments.map((file, index) => <AttachmentCard key={file.state === "available" ? file.id : index} file={file}/>)}
    </div>}
    {(enabled || reactions.length > 0) && <div className="office-comment-reactions">
      {reactions.map((each) => <button type="button" key={each.emoji} aria-pressed={each.mine} disabled={!enabled || saving}
        aria-label={t("office.comments.reaction", { emoji: each.emoji, count: each.count })} onClick={() => { void react(each.emoji); }}>{each.emoji} {each.count}</button>)}
      {enabled && <button type="button" ref={trigger} disabled={saving} aria-label={t("office.comments.addReaction")} title={t("office.comments.addReaction")}
        aria-haspopup="dialog" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}><SmilePlus size={18}/></button>}
    </div>}
    {choosing && enabled && <EmojiPicker trigger={trigger} onClose={() => setChoosing(false)} onPick={(emoji) => { void react(emoji); }}/>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

/** All mounted views of the same SDK thread share its in-flight request for this reader. */
export function registerCommentMedia(api: Pick<FUniver, "registerComponent"> & { setCommentReactionAsync?: SetReaction }, file: string) {
  const sdk: Partial<{ THREAD_COMMENT_EDITOR_TOOLS_COMPONENT: string; THREAD_COMMENT_ITEM_FOOTER_COMPONENT: string }> = commentUi as object;
  if (!sdk.THREAD_COMMENT_EDITOR_TOOLS_COMPONENT || !sdk.THREAD_COMMENT_ITEM_FOOTER_COMPONENT) return;
  const pending = new Map<string | undefined, Promise<ThreadDetails>>();
  const read: ReadThread = (threadId, afterPending = false) => {
    const previous = pending.get(threadId);
    if (previous) {
      // A reaction may arrive while an earlier read still represents the old counts.
      return afterPending ? previous.then(() => read(threadId), () => read(threadId)) : previous;
    }
    const request = callCapability<ThreadDetails>("office.comment.list", { id: file, ...(threadId ? { threadId } : { limit: 1 }) }).finally(() => pending.delete(threadId));
    pending.set(threadId, request);
    return request;
  };
  const setReaction = api.setCommentReactionAsync?.bind(api);
  api.registerComponent(sdk.THREAD_COMMENT_EDITOR_TOOLS_COMPONENT, (tools: ToolsProps) => <ComposerTools tools={tools} read={read}/>);
  api.registerComponent(sdk.THREAD_COMMENT_ITEM_FOOTER_COMPONENT, (row: ItemProps) => <CommentFooter row={row} read={read} setReaction={setReaction}/>);
}
