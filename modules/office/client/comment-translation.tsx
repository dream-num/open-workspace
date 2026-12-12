import { useEffect, useMemo, useRef, useState } from "react";
import { callCapability, capabilityCatalog } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { ChevronRight, X } from "@open-workspace/client-core/ui/icons";
import { interfaceLanguages } from "@open-workspace/core/localization";
import "./comment-translation.css";

interface Comment {
  unitId: string; subUnitId: string; threadId: string; commentId: string; text: string;
}
interface Answer { text: string; sameLanguage?: boolean }
interface Translation { to: string; answer?: Answer; failed?: boolean }

// All comments in an open view share a single catalog lookup. Recheck when the view reopens.
let users = 0;
let offered: Promise<boolean> | undefined;
export function useCommentTranslationAvailable() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    users++;
    offered ??= capabilityCatalog().then(entries => entries.some(({ id: capability, availability }) => capability === "office.comment.translate" && availability.state === "ready"), () => false);
    void offered.then(value => { if (active) setReady(value); });
    return () => {
      active = false;
      if (--users === 0) offered = undefined;
    };
  }, []);
  return ready;
}

// SDK menu and footer are separate slots. Broadcast one request to mounted copies of this exact comment.
// Only the footer owns the result. Closing the editor or changing the text removes it.
type Listener = (comment: Comment, to: string, request: () => Promise<Answer>) => void;
const listeners = new Set<Listener>();

function translate(comment: Comment, to: string) {
  const { unitId: id, threadId, commentId } = comment;
  let pending: Promise<Answer> | undefined;
  const request = () => pending ??= callCapability<Answer>("office.comment.translate", { id, threadId, commentId, to });
  for (const notify of listeners) notify(comment, to, request);
}

// Keep the three Chinese targets distinct while omitting redundant regions for other languages.
const displayTags: Record<string, string> = { "zh-CN": "zh-Hans", "zh-TW": "zh-Hant", "zh-HK": "zh-HK" };
function languageName(tag: string, names: Intl.DisplayNames) {
  return names.of(displayTags[tag] ?? tag.split("-")[0]) ?? tag;
}

export function CommentTranslationMenu(comment: Comment) {
  const t = useT();
  const locale = useLocale();
  const names = useMemo(() => new Intl.DisplayNames([locale], { type: "language" }), [locale]);
  const target = interfaceLanguages.find(item => item.tag === locale)?.tag ?? "en-US";
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const choose = (to: string) => {
    close();
    translate(comment, to);
  };
  function close() {
    list.current?.hidePopover?.();
    setOpen(false);
  }
  function show(focus = false) {
    const menu = list.current;
    const rect = trigger.current?.parentElement?.getBoundingClientRect();
    if (!menu || !rect) return;
    setOpen(true);
    // Render above the SDK dropdown's overflow, but keep DOM ancestry for focus and dismissal.
    if (menu.showPopover) {
      if (!menu.matches(":popover-open")) menu.showPopover();
      const width = menu.offsetWidth;
      const left = rect.left >= width + 8 ? rect.left - width : Math.min(rect.right, window.innerWidth - width - 8);
      menu.style.left = Math.max(8, left) + "px";
      menu.style.top = Math.max(8, Math.min(rect.top, window.innerHeight - menu.offsetHeight - 8)) + "px";
    }
    if (focus) menu.querySelector("button")?.focus();
  }
  return <li className="office-comment-translate" onPointerEnter={event => { if (event.pointerType === "mouse") show(); }}
    onPointerLeave={event => { if (event.pointerType === "mouse" && !list.current?.contains(document.activeElement)) close(); }}
    onKeyDown={event => {
      if (event.key === "ArrowRight") { event.preventDefault(); show(true); }
      if (event.key === "ArrowLeft" && open) { event.preventDefault(); close(); trigger.current?.focus(); }
    }}>
    <button type="button" onClick={() => choose(target)}>{t("office.comments.translate", { language: languageName(target, names) })}</button>
    <button type="button" aria-label={t("office.translation.language")} title={t("office.translation.language")} aria-expanded={open} ref={trigger}
      onClick={event => { event.stopPropagation(); show(true); }}><ChevronRight size={18}/></button>
    <div ref={list} popover="manual" className="office-comment-languages" data-open={open}>
      {interfaceLanguages.map(({ tag }) => <button key={tag} type="button" onClick={() => choose(tag)}>
        {languageName(tag, names)}
      </button>)}
    </div>
  </li>;
}

export function CommentTranslationResult({ unitId, subUnitId, threadId, commentId, text }: Comment) {
  const t = useT();
  const locale = useLocale();
  const [result, setResult] = useState<Translation>();
  const current = useRef<Promise<Answer> | undefined>(undefined);
  const clear = () => { current.current = undefined; setResult(undefined); };
  useEffect(() => {
    clear();
    const listen: Listener = (comment, to, request) => {
      if (comment.unitId !== unitId || comment.subUnitId !== subUnitId || comment.threadId !== threadId
        || comment.commentId !== commentId || comment.text !== text) return;
      const answer = request();
      current.current = answer;
      setResult({ to });
      void answer.then(value => {
        if (current.current === answer) setResult({ to, answer: value });
      }, () => {
        if (current.current === answer) setResult({ to, failed: true });
      });
    };
    listeners.add(listen);
    return () => { listeners.delete(listen); current.current = undefined; };
  }, [unitId, subUnitId, threadId, commentId, text]);
  if (!result) return null;
  const { to, answer, failed } = result;
  let label = t("office.comments.translating");
  if (failed) label = t("office.comments.translationFailed");
  else if (answer?.sameLanguage) label = t("office.comments.sameLanguage");
  else if (answer) label = t("office.comments.translated", { language: languageName(to, new Intl.DisplayNames([locale], { type: "language" })) });
  return <div className="office-comment-translation" role="status">
    <div>{label}<button type="button" aria-label={t("office.comments.hideTranslation")} onClick={clear}><X size={16}/></button></div>
    {answer && !answer.sameLanguage && <span dir="auto" lang={to}>{answer.text}</span>}
  </div>;
}
