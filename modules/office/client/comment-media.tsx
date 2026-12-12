import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import type { FUniver } from "@univerjs/core/facade";
import * as commentUi from "@univerjs/thread-comment-ui";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useT } from "@open-workspace/client-core/i18n";
import { Miniature } from "@open-workspace/client-core/Miniature";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { EmojiPicker, useEmojiGlyph } from "@open-workspace/client-core/ui/EmojiPicker";
import { Paperclip, Play, Smile, SmilePlus, X } from "@open-workspace/client-core/ui/icons";
import { uploadIcon, viewerFor } from "@open-workspace/client-core/uploads";
import { routes } from "@open-workspace/core/api";
import { OFFICE_COMMENT_REACTION_CHANGED } from "@open-workspace/core/office-mention";
import { documentRoute } from "@open-workspace/core/navigation";
import { CommentTranslationMenu, CommentTranslationResult, useCommentTranslationAvailable } from "./comment-translation";
import { commentPermalink } from "./comment-permalink";
import { CommentFileIcon } from "./comment-file-icon";

/** The optional public slots on the comment SDK. Older installations keep using the default editor. */
interface ToolsProps {
  unitId: string; threadId?: string; attachments: readonly string[]; submitting: boolean;
  onAttachmentsChange(ids: string[]): void;
  insertText(text: string): Promise<boolean>;
  setPending(pending: boolean): void;
}
interface ItemProps {
  unitId: string; subUnitId: string; threadId: string; commentId: string; attachments: readonly string[]; canReply: boolean; resolved: boolean;
  text?: string; actionsContainer?: HTMLElement;
}
function commentCard(button: HTMLButtonElement) {
  return button.closest("[data-comment-thread-id]");
}

interface Reaction { emoji: string; count: number; mine: boolean }
type SetReaction = (options: Pick<ItemProps, "unitId" | "subUnitId" | "threadId" | "commentId"> & { emoji: string; active: boolean }) => Promise<{ supported: boolean }>;
type Attachment = { state: "restricted" } | { state: "available"; id: string; name: string; kind: string; mimeType?: string; preview?: string };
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

type AvailableAttachment = Extract<Attachment, { state: "available" }>;

/** Image editor files keep a catalog thumbnail alongside their editable document. */
function ImageDocumentAttachment({ file }: { file: AvailableAttachment }) {
  const t = useT();
  const [saved, setSaved] = useState<string | null>();
  const [failedPreview, setFailedPreview] = useState<string>();
  useEffect(() => {
    if (file.preview !== undefined) return;
    let active = true;
    void fileAsNow(file.id).then((entry) => {
      if (active) setSaved(entry ? entry.preview ?? "" : null);
    }, () => { if (active) setSaved(null); });
    return () => { active = false; };
  }, [file]);

  const preview = file.preview ?? saved;
  if (preview === null) return <span className="office-comment-unavailable">{t("office.comments.unavailableAttachment")}</span>;
  return <a className="office-comment-media" aria-label={file.name} href={"#" + documentRoute(file.id)} target="_blank" rel="noopener"
    onError={() => setFailedPreview(preview)}>
    <Miniature kind="image" preview={failedPreview === preview ? undefined : preview}/>
  </a>;
}

function MediaAttachment({ file, kind }: { file: AvailableAttachment; kind: "image" | "video" }) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const href = "#" + documentRoute(file.id);
  const src = routes.fileContent(encodeURIComponent(file.id));
  if (failed) {
    const Icon = uploadIcon({ name: file.name, mediaType: file.mimeType });
    return <a className="office-comment-media office-comment-missing-preview" href={href} target="_blank" rel="noopener"
      aria-label={t("office.comments.openWithoutPreview", { name: file.name })}><Icon size={24} aria-hidden/></a>;
  }
  if (kind === "image") return <a className="office-comment-media" href={href} target="_blank" rel="noopener">
    <img src={src} alt={file.name} loading="lazy" onError={() => setFailed(true)}/>
  </a>;

  function showFrame(player: HTMLVideoElement) {
    // The opening frame is often black. Seek a short way into the original without starting playback.
    if (player.paused && player.duration > 0) player.currentTime = Math.min(1, player.duration / 4);
  }
  function play() {
    const player = video.current;
    if (!player) return;
    if (player.readyState >= HTMLMediaElement.HAVE_METADATA) player.currentTime = 0;
    void player.play().catch((cause: Error) => { if (cause.name !== "AbortError") setFailed(true); });
  }
  return <div className={playing ? "office-comment-media is-playing" : "office-comment-media"}>
    <video ref={video} controls={playing} playsInline preload="metadata" src={src} aria-label={file.name}
      onLoadedMetadata={(event) => showFrame(event.currentTarget)} onPlay={() => setPlaying(true)} onError={() => setFailed(true)}
      onEnded={(event) => { setPlaying(false); showFrame(event.currentTarget); }}/>
    {!playing && <button type="button" className="office-comment-play" aria-label={t("office.comments.playVideo", { name: file.name })}
      onMouseDown={(event) => event.preventDefault()} onClick={play}><Play size={20} aria-hidden/></button>}
  </div>;
}

function AttachmentCard({ file }: { file: Attachment }) {
  const t = useT();
  if (file.state === "restricted") return <span className="office-comment-unavailable">{t("office.comments.unavailableAttachment")}</span>;
  if (file.kind === "image") return <ImageDocumentAttachment file={file}/>;
  const media = { name: file.name, mediaType: file.mimeType };
  const viewer = file.kind === "upload" ? viewerFor(media) : undefined;
  if (viewer === "image" || viewer === "video") return <MediaAttachment file={file} kind={viewer}/>;
  return <a className="office-comment-file" href={"#" + documentRoute(file.id)} target="_blank" rel="noopener"><CommentFileIcon file={{ ...media, kind: file.kind }}/>{file.name}</a>;
}

type QuotedFiles = Pick<ItemProps, "unitId" | "threadId" | "commentId" | "attachments">;

/** Resolve the quote through the same reader-specific list as the original, never from a copied URL. */
function ReplyAttachment({ quote, read }: { quote: QuotedFiles; read: ReadThread }) {
  const t = useT();
  const { details } = useThread(read, quote.unitId, quote.threadId, quote.attachments);
  const [failed, setFailed] = useState<string>();
  const files = details?.threads[0]?.comments.find((item) => item.commentId === quote.commentId)?.attachments;
  const file = files?.[0];
  if (!file) return <Paperclip size={16} aria-hidden/>;
  if (file.state === "restricted") return <span className="office-quote-file">{t("office.comments.unavailableAttachment")}</span>;
  const media = { name: file.name, mediaType: file.mimeType };
  const kind = file.kind === "upload" ? viewerFor(media) : undefined;
  const src = routes.fileContent(encodeURIComponent(file.id));
  const fallback = <CommentFileIcon file={{ ...media, kind: file.kind }}/>;
  const more = files.length > 1 ? <small>+{files.length - 1}</small> : null;
  if (kind === "image" || kind === "video" || file.kind === "image") {
    return <span className="office-quote-media" title={file.name}>
      {failed === file.id ? fallback : file.kind === "image" ? <Miniature kind="image" preview={file.preview}/>
        : kind === "image" ? <img src={src} loading="lazy" alt={file.name} onError={() => setFailed(file.id)}/>
          : <><video muted playsInline preload="metadata" aria-label={file.name} src={src} onError={() => setFailed(file.id)}/><Play size={14} aria-hidden/></>}
      {more}
    </span>;
  }
  return <span className="office-quote-file">{fallback}<bdi>{file.name}</bdi>{more}</span>;
}

function ComposerTools({ tools, read }: { tools: ToolsProps; read: ReadThread }) {
  const t = useT();
  const { details } = useThread(read, tools.unitId, tools.threadId);
  const [choosing, setChoosing] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [error, setError] = useState("");
  const [files, setFiles] = useState<Map<string, Attachment>>(() => new Map());
  const trigger = useRef<HTMLButtonElement>(null);
  const attachments = tools.attachments;
  const ids = JSON.stringify(attachments);
  useEffect(() => {
    if (!attachments.length) { setFiles(new Map()); return; }
    let live = true;
    let pending = false;
    async function refresh() {
      if (pending) return;
      pending = true;
      const entries = await Promise.all(attachments.map(async (id): Promise<[string, Attachment]> => {
        const file = await fileAsNow(id).catch(() => null);
        return [id, file ? { state: "available", id, name: file.name, kind: file.kind, mimeType: file.mediaType, preview: file.preview ?? "" } : { state: "restricted" }];
      }));
      if (live) setFiles(new Map(entries));
      pending = false;
    }
    void refresh();
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", visible);
    const timer = window.setInterval(visible, 60_000);
    return () => { live = false; window.removeEventListener("focus", visible); window.clearInterval(timer); };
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
    {attachments.length > 0 && <ul className="office-comment-attachments" aria-label={t("office.comments.attachments")}>
      {attachments.map((id) => {
        const file = files.get(id);
        const name = file?.state === "available" ? file.name : t("office.comments.unavailableAttachment");
        return <li key={id}>{file ? <AttachmentCard file={file}/> : <Paperclip size={16} aria-hidden/>}
          <button type="button" className="office-comment-remove" disabled={tools.submitting} aria-label={t("office.comments.removeAttachment", { name })}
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
    {emoji && <EmojiPicker beside={commentCard} unicodeOnly trigger={trigger} onClose={() => setEmoji(false)} onPick={(value) => { void insert(value); }}/>}
    {choosing && <FilePicker title={t("office.comments.attachFiles")} action={t("office.comments.attach")} multiple protectedFiles already={[...attachments]} limit={20}
      uploadFolder={folder} onClose={closePicker} onPick={({ files }) => {
        tools.onAttachmentsChange([...new Set([...attachments, ...files.map((file) => file.id)])]);
        closePicker();
      }}/>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

type MenuProps = Pick<ItemProps, "unitId" | "subUnitId" | "threadId" | "commentId"> & {
  text: string; renderMenu(item?: ReactNode): ReactNode;
};

function CommentMenu({ renderMenu, ...comment }: MenuProps) {
  const t = useT();
  const available = useCommentTranslationAvailable();
  const hasText = Boolean(comment.text.trim());
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(hasText ? comment.text : commentPermalink(comment));
      setNotice(t(hasText ? "office.comments.textCopied" : "workspace.linkCopied"));
    } catch {
      setNotice(t(hasText ? "office.comments.copyTextFailed" : "office.comments.copyFailed"));
    }
  }

  return <>
    {renderMenu(<>
      <li><button type="button" onClick={() => { void copy(); }}>{t(hasText ? "office.comments.copyText" : "office.comments.copyThreadLink")}</button></li>
      {available && hasText && <CommentTranslationMenu {...comment}/>}
    </>)}
    {notice && <span className="office-comment-copy-notice" role="status">{notice}</span>}
  </>;
}

function ReactionButtons({ reactions, disabled, react }: { reactions: Reaction[]; disabled: boolean; react(value: string): Promise<void> }) {
  const t = useT();
  const Glyph = useEmojiGlyph();
  return <>{reactions.map((each) => <button type="button" key={each.emoji} aria-pressed={each.mine} disabled={disabled}
    aria-label={t("office.comments.reaction", { emoji: each.emoji, count: each.count })} onClick={() => { void react(each.emoji); }}>
    <Glyph value={each.emoji}/> <span>{each.count}</span>
  </button>)}</>;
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
  const action = enabled && <button type="button" ref={trigger} disabled={saving} aria-label={t("office.comments.addReaction")}
    aria-haspopup="dialog" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}><SmilePlus size={18}/></button>;
  return <div className="office-comment-footer" onClick={(event) => event.stopPropagation()}>
    {row.text && <CommentTranslationResult unitId={row.unitId} subUnitId={row.subUnitId} threadId={row.threadId} commentId={row.commentId} text={row.text}/>}
    {attachments.length > 0 && <div className="office-comment-attachments" role="group" aria-label={t("office.comments.attachments")}>
      {attachments.map((file, index) => <AttachmentCard key={file.state === "available" ? file.id : index} file={file}/>)}
    </div>}
    {row.actionsContainer && action && createPortal(action, row.actionsContainer)}
    {((enabled && !row.actionsContainer) || reactions.length > 0) && <div className="office-comment-reactions">
      {reactions.length > 0 && <ReactionButtons reactions={reactions} disabled={!enabled || saving} react={react}/>}
      {!row.actionsContainer && action}
    </div>}
    {choosing && enabled && <EmojiPicker beside={commentCard} trigger={trigger} onClose={() => setChoosing(false)} onPick={(emoji) => { void react(emoji); }}/>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

/** All mounted views of the same SDK thread share its in-flight request for this reader. */
export function registerCommentMedia(api: Pick<FUniver, "registerComponent"> & { setCommentReactionAsync?: SetReaction }, file: string) {
  const sdk: Partial<{ THREAD_COMMENT_EDITOR_TOOLS_COMPONENT: string; THREAD_COMMENT_ITEM_FOOTER_COMPONENT: string; THREAD_COMMENT_ITEM_MENU_COMPONENT: string; THREAD_COMMENT_REPLY_ATTACHMENT_COMPONENT: string }> = commentUi as object;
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
  if (sdk.THREAD_COMMENT_REPLY_ATTACHMENT_COMPONENT) {
    api.registerComponent(sdk.THREAD_COMMENT_REPLY_ATTACHMENT_COMPONENT, (quote: QuotedFiles) => <ReplyAttachment quote={quote} read={read}/>);
  }
  if (sdk.THREAD_COMMENT_ITEM_MENU_COMPONENT) api.registerComponent(sdk.THREAD_COMMENT_ITEM_MENU_COMPONENT, CommentMenu);
  api.registerComponent(sdk.THREAD_COMMENT_ITEM_FOOTER_COMPONENT, (row: ItemProps) => <CommentFooter row={row} read={read} setReaction={setReaction}/>);
}
