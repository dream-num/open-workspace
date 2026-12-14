import { useEffect, useRef, useState, type ReactNode } from "react";
import { appName } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { arrangeNavigation, NAVIGATION_SEPARATOR } from "@open-workspace/client-core/navigation";
import { appPath, useOfferedWorkspaceEntries, useRailRecentItems } from "@open-workspace/client-core/shell";
import { AtSign, House, MessageSquare, Star } from "@open-workspace/client-core/ui/icons";
import { MeetMenu, type MeetAction, type MeetView } from "./MailMeet";

// Match the workspace rail's grace period for crossing from an icon to its shortcuts.
const OPEN_DELAY = 130;
const CLOSE_DELAY = 180;

function ChatShortcuts() {
  const t = useT();
  const { items } = useRailRecentItems("chat");
  return <>
    <a href="#/chat"><House size={20}/>{t("workspace.interface.chatHome")}</a>
    <a href="#/chat/mentions"><AtSign size={20}/>{t("workspace.interface.chatMentions")}</a>
    <a href="#/chat/starred"><Star size={20}/>{t("workspace.interface.chatStarred")}</a>
    {items.length > 0 && <>
      <h3>{t("workspace.interface.recentChats")}</h3>
      {items.map(item => <a key={item.id} href={item.href}><MessageSquare size={20}/><span>{item.title}</span></a>)}
    </>}
  </>;
}

/** A page can offer its own rail when the outer shell doesn't already have one. */
export function MailSidebar({ inline, expanded, unread = 0, inbox, children, meet, select, act }: {
  inline: boolean; expanded: boolean; unread?: number; inbox: string; children: ReactNode;
  meet?: MeetView; select(view?: MeetView): void; act(action: MeetAction): void;
}) {
  if (!inline) return children;
  const meetingMenu = <MeetMenu view={meet} select={select} act={act}/>;
  return <>
    <CommunicationRail unread={unread} inbox={inbox} folders={expanded && !meet ? null : children}
      meetings={expanded && meet ? null : meetingMenu} inMeet={Boolean(meet)} select={select}/>
    {expanded && (meet ? meetingMenu : children)}
  </>;
}

function CommunicationRail({ unread, inbox, folders, meetings, inMeet, select }: {
  unread: number; inbox: string; folders: ReactNode; meetings: ReactNode; inMeet: boolean; select(view?: MeetView): void;
}) {
  const t = useT();
  const locale = useLocale();
  const offered = useOfferedWorkspaceEntries();
  const entries = arrangeNavigation("rail", offered);
  const [open, setOpen] = useState<string>();
  const timer = useRef(0);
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
  }, [folded, inMeet]);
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

  return <nav className="ml-rail" aria-label={t("mail.rail.apps")}>
    {entries.map(entry => {
      if (entry === NAVIGATION_SEPARATOR || !entry.app || entry.app.state === "planned") return null;
      const app = entry.app;
      const name = appName(app, locale);
      const mail = app.id === "mail";
      const Icon = app.id === "chat" ? MessageSquare : app.icon;
      let shortcuts: ReactNode;
      if (mail) shortcuts = folders;
      if (app.id === "chat") shortcuts = <ChatShortcuts/>;
      if (app.id === "meet") shortcuts = meetings;
      const current = inMeet ? app.id === "meet" : mail;
      const active = open === app.id;
      return <div key={app.id} className="ml-rail-entry"
        onPointerEnter={event => {
          if (event.pointerType !== "touch") show(shortcuts ? app.id : undefined, OPEN_DELAY);
        }}
        onPointerLeave={event => {
          if (!event.currentTarget.querySelector(":focus-visible")) show(undefined, CLOSE_DELAY);
        }}
        onBlur={event => { if (active && !event.currentTarget.contains(event.relatedTarget)) show(); }}>
        <a className="ml-rail-link" href={mail ? inbox : appPath(app)} aria-current={current ? "page" : undefined}
          aria-label={name} aria-description={mail && unread > 0 ? t("mail.web.unreadCount", { count: unread }) : undefined}
          aria-expanded={shortcuts ? active : undefined} ref={active ? trigger : undefined}
          onClick={event => {
            show();
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            if (app.id === "meet" || (inMeet && mail)) {
              event.preventDefault();
              select(mail ? undefined : "home");
            }
          }}
          onKeyDown={event => {
            if (!shortcuts || (event.key !== "ArrowDown" && event.key !== " ")) return;
            event.preventDefault();
            show(app.id);
            requestAnimationFrame(() => trigger.current?.nextElementSibling?.querySelector<HTMLElement>("a, button:enabled")?.focus());
          }}>
          <span className="ml-rail-icon" aria-hidden="true">
            {Icon && <Icon size={20} filled={current}/>}
            {mail && unread > 0 && <span className="ml-rail-count">{unread > 99 ? "99+" : unread}</span>}
          </span>
          <span>{name}</span>
        </a>
        {active && shortcuts && <div className="ml-rail-popup" role="group" aria-label={name}
          onPointerEnter={() => show(app.id)} onClick={event => {
            if (!(event.target as Element).closest("a, button")) return;
            if (mail && inMeet) select();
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
