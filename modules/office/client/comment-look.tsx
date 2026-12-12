import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentType, type RefAttributes } from "react";
import { DefaultUserInfo, ISidebarService, USER_INFO_COMPONENT, useDependency, type IUserInfoProps } from "@univerjs/ui";
import type { FUniver } from "@univerjs/core/facade";
import * as commentUi from "@univerjs/thread-comment-ui";
import { ThreadCommentModel } from "@univerjs/thread-comment";
import { OFFICE_MENTION_WITHOUT_NOTIFYING } from "@open-workspace/core/office-mention";
import { CustomRangeType, isCommentEditorID, LocaleService, type IDocumentBody, type ILanguagePack, type Univer } from "@univerjs/core";
import { displayFormats } from "@open-workspace/client-core/localization";
import { translateText, useT, type Locale } from "@open-workspace/client-core/i18n";
import { MentionChip, PersonName } from "@open-workspace/client-core/people/PersonCard";
import { readCard } from "@open-workspace/client-core/people/directory";
import { ChevronDown, ChevronUp } from "@open-workspace/client-core/ui/icons";
import { CommentPermalink } from "./comment-permalink";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { CommentLink, commentLinkComponent, CommentLinkDraft, markCommentLinks } from "./comment-links";
import { quietReply } from "./mention-preference";
import { commentTime } from "./comment-time";
import { univerLocale } from "./commands";
import "./comments.css";

/*
 * The workspace's comment labels, people and editor integrations. The SDK owns the thread, its rich-text editor and
 * the commands that write the draft. The host draws directory identities and attaches its picker to the active editor.
 */

/** Google's words in English and Chinese. The other languages keep the SDK's own, which are already theirs. */
export function commentTexts(locale: Locale): ILanguagePack {
  if (!/^(en|zh-CN)/.test(locale)) return {};
  const text = (id: string, english: string) => translateText(`office.comments.${id}`, english, locale);
  const title = text("title", "Comments"), open = { addComment: text("insert", "Add comment"), openComments: title };
  return {
    "docs-thread-comment-ui": { panel: open }, "sheets-thread-comment-ui": { menu: open },
    "slides-thread-comment-ui": open, "bases-thread-comment-ui": open, "boards-thread-comment-ui": open,
    "thread-comment-ui": {
      panel: {
        title, empty: text("empty", "No comments yet"), reset: text("reset", "Clear filters"),
        addComment: text("add", "Comment"), solved: text("resolved", "Resolved"),
      },
      editor: { placeholder: text("placeholder", "Reply or add others with @"), reply: text("reply", "Reply") },
      item: {
        markResolved: text("resolve", "Mark as resolved and hide discussion"), markUnresolved: text("reopen", "Re-open"),
        delete: text("delete", "Delete"), more: text("more", "More options"),
      },
      filter: {
        sheet: { all: text("allSheets", "All sheets"), current: text("thisSheet", "This sheet") },
        status: {
          all: text("allComments", "All comments"), resolved: text("resolved", "Resolved"),
          unsolved: text("open", "Open"), concernMe: text("forYou", "For you"),
        },
      },
    },
  };
}

function CommentPerson(props: IUserInfoProps) {
  // The released SDK only sends comment-author. The host editor SDK also identifies each saved mention.
  const scene: string = props.context.scene;
  if (scene === "comment-mention" && props.part === "name" && props.user.userId) return <MentionChip id={props.user.userId}/>;
  return scene === "comment-author" ? <CommentAuthor {...props}/> : <DefaultUserInfo {...props}/>;
}

function CommentAuthor({ user, part, context }: IUserInfoProps) {
  const t = useT();
  const model = useDependency(ThreadCommentModel);
  const [picture, setPicture] = useState<string>();
  const id = user.userId;
  useEffect(() => {
    if (part !== "avatar" || !id) return;
    let shown = true;
    void readCard(id).then((card) => { if (shown) setPicture(card?.picture); });
    return () => { shown = false; };
  }, [id, part]);
  if (part === "avatar") return <Avatar user={{ id, name: user.name ?? "", picture: picture ?? user.avatar }} size={32}/>;
  const written = context.unitId && context.subUnitId && context.commentId
    ? model.getComment(context.unitId, context.subUnitId, context.commentId)?.dT : undefined;
  return <>
    {id ? <PersonName id={id} entry={user.name ? { name: user.name } : undefined} className="office-comment-name"/> : <span className="office-comment-name">{user.name}</span>}
    {written && <span className="office-comment-time">{commentTime(written, t("office.comments.today", { time: "{time}" }), displayFormats())}</span>}
  </>;
}

/** The SDK supplies each mounted draft's actual editor ID, including replies and edits. */
function registerCommentEditors(api: FUniver, univer: Univer) {
  type Draft = { text: IDocumentBody; attachments?: string[] };
  type EditorProps = { editorId: string; onSave?: (draft: Draft, isCurrentDraft?: () => boolean) => Promise<boolean | void> };
  type EditorRef = { reply(text: IDocumentBody): void };
  const sdk: {
    THREAD_COMMENT_EDITOR_COMPONENT?: string;
    ThreadCommentEditor?: ComponentType<EditorProps & RefAttributes<EditorRef>>;
  } = commentUi as object;
  const Editor = sdk.ThreadCommentEditor;
  if (!sdk.THREAD_COMMENT_EDITOR_COMPONENT || !Editor) return isCommentEditorID;

  const mounted = new Map<string, number>();
  const MentionEditor = forwardRef<EditorRef, EditorProps>((props, ref) => {
    const editor = useRef<EditorRef>(null);
    useImperativeHandle(ref, () => ({
      reply(text) {
        if (!quietReply(api)) return editor.current?.reply(text);
        const customRanges = text.customRanges?.map((range) => range.rangeType === CustomRangeType.MENTION
          ? { ...range, properties: { ...range.properties, [OFFICE_MENTION_WITHOUT_NOTIFYING]: true } } : range);
        editor.current?.reply({ ...text, customRanges });
      },
    }), []);
    useLayoutEffect(() => {
      const id = props.editorId;
      mounted.set(id, (mounted.get(id) ?? 0) + 1);
      return () => {
        const remaining = (mounted.get(id) ?? 1) - 1;
        if (remaining) mounted.set(id, remaining);
        else mounted.delete(id);
      };
    }, [props.editorId]);
    // Forward the complete native draft, including attachments, save callbacks and the addressed-reply ref.
    if (!commentLinkComponent) return <Editor {...props} ref={editor}/>;
    return <CommentLinkDraft editorId={props.editorId} injector={univer.__getInjector()}>
      <Editor {...props} ref={editor} onSave={async (draft, isCurrentDraft) => props.onSave?.({ ...draft, text: markCommentLinks(draft.text) }, isCurrentDraft)}/>
    </CommentLinkDraft>;
  });
  api.registerComponent(sdk.THREAD_COMMENT_EDITOR_COMPONENT, MentionEditor);
  return (id: string) => mounted.has(id);
}

type HeaderProps = {
  unitId: string; subUnitId: string; threadId: string; commentId: string;
  onPrevious?: () => void; onNext?: () => void;
};

function CommentHeader({ onPrevious, onNext, ...target }: HeaderProps) {
  const t = useT();
  return <>
    <button type="button" className="ow-comment-header-action" data-comment-prev aria-label={t("office.comments.previous")}
      disabled={!onPrevious} onClick={onPrevious}><ChevronUp size={18}/></button>
    <button type="button" className="ow-comment-header-action" data-comment-next aria-label={t("office.comments.next")}
      disabled={!onNext} onClick={onNext}><ChevronDown size={18}/></button>
    <span className="office-comment-divider" aria-hidden="true"/>
    <CommentPermalink {...target}/>
  </>;
}

/** Gives the comments the workspace's words, draws their authors the workspace's way and marks the side panel while it holds comments, for the stylesheet. */
export function dressComments(univer: Univer, api: FUniver, container: HTMLElement, locale: Locale) {
  const injector = univer.__getInjector();
  injector.get(LocaleService).load({ [univerLocale(locale)]: commentTexts(locale) as never });
  api.registerComponent(USER_INFO_COMPONENT, CommentPerson);
  const sdk: { THREAD_COMMENT_HEADER_COMPONENT?: string } = commentUi as object;
  if (sdk.THREAD_COMMENT_HEADER_COMPONENT) api.registerComponent(sdk.THREAD_COMMENT_HEADER_COMPONENT, CommentHeader);
  if (commentLinkComponent) api.registerComponent(commentLinkComponent, CommentLink);
  const watching = injector.get(ISidebarService).sidebarOptions$.subscribe((options) => {
    const comments = /comment/i.test(`${options.id ?? ""} ${options.children?.label ?? ""}`);
    // Each editor's plugin names the panel its own way, some by the button that opens it. It is one panel in all of them.
    if (comments && options.header) options.header.title = "thread-comment-ui.panel.title";
    container.toggleAttribute("data-comments-open", Boolean(options.visible && comments));
  });
  univer.onDispose(() => watching.unsubscribe());
  return registerCommentEditors(api, univer);
}
