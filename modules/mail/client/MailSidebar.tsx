import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { appName } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { arrangeNavigation, NAVIGATION_SEPARATOR } from "@open-workspace/client-core/navigation";
import { appPath, useOfferedWorkspaceEntries } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { AtSign, FileText, House, Mail, MessageSquare, Send, Star } from "@open-workspace/client-core/ui/icons";
import { MeetDialog, MeetMenu, useMeetDialog, type MeetAction, type Schedule } from "./MailMeet";
import "./mail.css";
import "./inline.css";

// Match the workspace rail's grace period for crossing from an icon to its shortcuts.
const OPEN_DELAY = 130;
const CLOSE_DELAY = 180;

// Keep the canonical link shareable. The extra navigation belongs to this history entry only.
function rememberRail() {
  if (/^#\/chat(?:[/?]|$)/.test(location.hash) && !history.state?.mailRail) {
    history.replaceState({ ...history.state, mailRail: true }, "");
  }
}

/** The Google frame also mounts this rail beside Chat. Follow Mail's last mailbox on return. */
export default function ChatRail() {
  const t = useT();
  const meeting = useMeetDialog();
  // Carry the same layout through the drawer, search and conversation history.
  useEffect(() => {
    window.addEventListener("hashchange", rememberRail);
    return () => window.removeEventListener("hashchange", rememberRail);
  }, []);
  const folders = <>
    <a href="#/mail"><Mail size={20}/>{t("mail.folder.inbox")}</a>
    <a href="#/mail//sent"><Send size={20}/>{t("mail.folder.sent")}</a>
    <a href="#/mail//drafts"><FileText size={20}/>{t("mail.folder.drafts")}</a>
  </>;
  const select = (code: string) => { location.hash = "#/mail?meet=" + encodeURIComponent(code); };
  return <>
    <CommunicationRail current="chat" inbox="#/mail" folders={folders}
      meetings={<MeetMenu select={select} act={meeting.act}/>} select={select}/>
    {meeting.action && <MeetDialog action={meeting.action} invite={meeting.invite} close={() => meeting.act()}/>}
  </>;
}

/** A page can offer its own rail when the outer shell doesn't already have one. */
export function MailSidebar({ inline, expanded, unread = 0, inbox, children, meet, schedule, select, act }: {
  inline: boolean; expanded: boolean; unread?: number; inbox: string; children: ReactNode;
  meet?: string; schedule: Schedule; select(code: string): void; act(action: MeetAction): void;
}) {
  if (!inline) return children;
  const meetingMenu = <MeetMenu view={meet} schedule={meet ? schedule : undefined} select={select} act={act}/>;
  return <>
    <CommunicationRail unread={unread} inbox={inbox} folders={expanded && !meet ? null : children}
      meetings={expanded && meet ? null : meetingMenu} current={meet ? "meet" : "mail"} select={select}/>
    {expanded && (meet ? meetingMenu : children)}
  </>;
}

function CommunicationRail({ unread = 0, inbox, folders, meetings, current, select }: {
  unread?: number; inbox: string; folders: ReactNode; meetings: ReactNode;
  current: "mail" | "chat" | "meet"; select(code: string): void;
}) {
  const t = useT();
  const locale = useLocale();
  const offered = useOfferedWorkspaceEntries();
  const entries = arrangeNavigation("rail", offered);
  const [open, setOpen] = useState<string>();
  const timer = useRef(0);
  const hovered = useRef<string>(undefined);
  const trigger = useRef<HTMLAnchorElement | null>(null);
  function show(id?: string, delay = 0) {
    clearTimeout(timer.current);
    if (delay) timer.current = window.setTimeout(() => setOpen(id), delay);
    else setOpen(id);
  }
  const folded = Boolean(folders);
  useEffect(() => {
    setOpen(undefined);
    return () => clearTimeout(timer.current);
  }, [folded, current]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (trigger.current?.parentElement?.contains(document.activeElement)) trigger.current.focus();
      show();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);

  if (current === "chat" && !offered.some(entry => entry.app?.id === "mail")) return null;
  return <nav className="ml-rail" aria-label={t("mail.rail.apps")} onClick={event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#/chat"]');
    if (!link) return;
    event.preventDefault();
    location.hash = link.hash;
    rememberRail();
  }}>
    {entries.map(entry => {
      if (entry === NAVIGATION_SEPARATOR || !entry.app || entry.app.state === "planned") return null;
      const app = entry.app;
      const name = appName(app, locale);
      const mail = app.id === "mail";
      const Icon = app.id === "chat" ? MessageSquare : app.icon;
      let shortcuts: ReactNode;
      if (mail) shortcuts = folders;
      if (app.id === "chat") {
        const Recent = app.recentShortcuts;
        shortcuts = <>
          <a href="#/chat"><House size={20}/>{t("workspace.interface.chatHome")}</a>
          <a href="#/chat/mentions"><AtSign size={20}/>{t("workspace.interface.chatMentions")}</a>
          <a href="#/chat/starred"><Star size={20}/>{t("workspace.interface.chatStarred")}</a>
          {Recent && <Suspense fallback={<LoadingBar label={t("mail.web.loading")}/>}><Recent/></Suspense>}
        </>;
      }
      if (app.id === "meet") shortcuts = meetings;
      const selected = current === app.id;
      const active = open === app.id;
      return <div key={app.id} className="ml-rail-entry"
        onPointerMove={event => {
          // A new page can mount the same link under a stationary pointer after a click.
          if (event.pointerType === "touch" || hovered.current === app.id) return;
          hovered.current = app.id;
          show(shortcuts ? app.id : undefined, OPEN_DELAY);
        }}
        onPointerLeave={event => {
          hovered.current = undefined;
          if (!event.currentTarget.querySelector(":focus-visible")) show(undefined, CLOSE_DELAY);
        }}
        onBlur={event => { if (active && !event.currentTarget.contains(event.relatedTarget)) show(); }}>
        <a className="ml-rail-link" href={mail ? inbox : appPath(app)} aria-current={selected ? "page" : undefined}
          aria-label={name} aria-description={mail && unread > 0 ? t("mail.web.unreadCount", { count: unread }) : undefined}
          aria-expanded={shortcuts ? active : undefined} ref={active ? trigger : undefined}
          onClick={event => {
            show();
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            if (app.id === "meet") {
              event.preventDefault();
              select("home");
            }
          }}
          onKeyDown={event => {
            if (!shortcuts || (event.key !== "ArrowDown" && event.key !== " ")) return;
            event.preventDefault();
            show(app.id);
            requestAnimationFrame(() => trigger.current?.nextElementSibling?.querySelector<HTMLElement>("a, button:enabled")?.focus());
          }}>
          <span className="ml-rail-icon" aria-hidden="true">
            {Icon && <Icon size={20} filled={selected}/>}
            {mail && unread > 0 && <span className="ml-rail-count">{unread > 99 ? "99+" : unread}</span>}
          </span>
          <span>{name}</span>
        </a>
        {active && shortcuts && <div className="ml-rail-popup" role="group" aria-label={name}
          onPointerEnter={() => show(app.id)} onClick={event => {
            if (!(event.target as Element).closest("a, button")) return;
            if (app.id === "meet") trigger.current?.focus();
            show();
          }}>
          {!mail && <h2>{name}</h2>}
          {shortcuts}
        </div>}
      </div>;
    })}
  </nav>;
}
