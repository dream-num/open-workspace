import { useEffect, useState } from "react";
import { ComponentManager, DefaultUserInfo, ISidebarService, USER_INFO_COMPONENT, useDependency, type IUserInfoProps } from "@univerjs/ui";
import { ThreadCommentModel } from "@univerjs/thread-comment";
import { LocaleService, type ILanguagePack, type Univer } from "@univerjs/core";
import { displayFormats } from "@open-workspace/client-core/localization";
import { translateText, useT, type Locale } from "@open-workspace/client-core/i18n";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { readCard } from "@open-workspace/client-core/people/directory";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { commentTime } from "./comment-time";
import { univerLocale } from "./commands";
import "./comments.css";

/*
 * How the SDK's comments look here: its threads, its editor and its commands, dressed as a Google editor's comments
 * (docs/ui/editor.md, "Comments"). The SDK offers three seams and this uses no other: its texts, the component that
 * draws a person, and its markup, which comments.css styles by the ids and roles of the pinned version.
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

/** A comment's author: the picture every other app shows of them, and under the name the time, which the SDK's own line gives in digits. */
function Author(props: IUserInfoProps) {
  return props.context.scene === "comment-author" ? <CommentAuthor {...props}/> : <DefaultUserInfo {...props}/>;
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

/** Gives the comments the workspace's words, draws their authors the workspace's way and marks the side panel while it holds comments, for the stylesheet. */
export function dressComments(univer: Univer, container: HTMLElement, locale: Locale) {
  const injector = univer.__getInjector();
  injector.get(LocaleService).load({ [univerLocale(locale)]: commentTexts(locale) as never });
  injector.get(ComponentManager).register(USER_INFO_COMPONENT, Author);
  const watching = injector.get(ISidebarService).sidebarOptions$.subscribe((options) => {
    const comments = /comment/i.test(`${options.id ?? ""} ${options.children?.label ?? ""}`);
    // Each editor's plugin names the panel its own way, some by the button that opens it. It is one panel in all of them.
    if (comments && options.header) options.header.title = "thread-comment-ui.panel.title";
    container.toggleAttribute("data-comments-open", Boolean(options.visible && comments));
  });
  univer.onDispose(() => watching.unsubscribe());
}
