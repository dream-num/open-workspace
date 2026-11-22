import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PersonCardData } from "@open-workspace/core/people";
import { appById, turnedOff } from "../apps.ts";
import { useSession } from "../account.ts";
import { useLocale, useT } from "../i18n/index.ts";
import { CalendarDays, Mail, MessagesSquare, Video } from "../ui/icons/index.ts";
import { usePersonCard, type PeopleQuery } from "./directory.ts";
import { Avatar } from "./PeopleList.tsx";

/*
 * The person card (PEO-002), as Google's hover card shows a person in Gmail, Chat and Docs: wherever a name is
 * shown, hovering it for a moment or focusing it opens the same card, with the picture, the name, the address, the
 * person's local time and groups, and the actions this workspace has: write in Chat, send mail, meet, schedule. An
 * action whose app is not installed, is still to come, or is turned off for the organization is left out. What the
 * card shows is what the server lets the reader see.
 */

const OPEN_AFTER = 500;
const CLOSE_AFTER = 300;

/** A name that opens the person's card on hover and on focus. */
export function PersonName({ id, name, resource, children, className }: {
  id: string; name: string; resource?: PeopleQuery["resource"]; children?: ReactNode; className?: string;
}) {
  const card = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<number>(undefined);
  const later = (next: boolean, after: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), after);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <span ref={anchor} className={`pp-name ${className ?? ""}`} tabIndex={0} aria-describedby={open ? card : undefined} aria-haspopup="dialog"
    aria-expanded={open} role="button"
    onMouseEnter={() => later(true, OPEN_AFTER)} onMouseLeave={() => later(false, CLOSE_AFTER)}
    onFocus={() => later(true, 0)} onBlur={() => later(false, CLOSE_AFTER)}
    onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); if (event.key === "Enter") setOpen(true); }}>
    {children ?? name}
    {open && anchor.current && <PersonCard id={id} name={name} resource={resource} cardId={card} anchor={anchor.current.getBoundingClientRect()}
      onEnter={() => window.clearTimeout(timer.current)} onLeave={() => later(false, CLOSE_AFTER)}/>}
  </span>;
}

function PersonCard({ id, name, resource, cardId, anchor, onEnter, onLeave }: {
  id: string; name: string; resource?: PeopleQuery["resource"]; cardId: string; anchor: DOMRect; onEnter: () => void; onLeave: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const card = usePersonCard(id, resource);
  const servicesOff = useSession()?.servicesOff;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, []);
  // An action is offered only where its app is here, built and on for the organization.
  const has = (app: string) => {
    const found = appById(app);
    return Boolean(found && found.state !== "planned" && !turnedOff(found, servicesOff));
  };
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - 368));
  const below = window.innerHeight - anchor.bottom > 260;
  const style = below ? { left, top: anchor.bottom + 8 } : { left, bottom: window.innerHeight - anchor.top + 8 };
  const shown: PersonCardData = card ?? { kind: "person", id, name };
  const localTime = shown.timeZone ? new Intl.DateTimeFormat(locale, { timeZone: shown.timeZone, hour: "numeric", minute: "2-digit" }).format(now) : undefined;
  return createPortal(<div id={cardId} className="pp-card" role="dialog" aria-label={t("workspace.people.cardOf", { name: shown.name })} style={style}
    onMouseEnter={onEnter} onMouseLeave={onLeave} onMouseDown={(event) => event.preventDefault()}>
    <div className="pp-card-head">
      <Avatar kind={shown.kind} name={shown.name} picture={shown.picture} size={64}/>
      <div className="pp-card-who">
        <h2>{shown.name}</h2>
        {shown.email && <p>{shown.email}</p>}
        {shown.guest && <span className="pp-tag">{t("workspace.people.guest")}</span>}
        {shown.of && <p>{t("workspace.people.agentOf", { name: shown.of.name })}</p>}
      </div>
    </div>
    {(localTime || shown.availability || shown.groups?.length) && <dl className="pp-card-facts">
      {localTime && <><dt>{t("workspace.people.localTime")}</dt><dd>{t("workspace.people.localTimeIs", { time: localTime })}</dd></>}
      {shown.availability && <><dt>{t("workspace.people.availability")}</dt><dd>{t(`workspace.people.availability.${shown.availability}`)}</dd></>}
      {Boolean(shown.groups?.length) && <><dt>{t("workspace.people.groups")}</dt><dd>{shown.groups!.map((group) => group.name).join(", ")}</dd></>}
    </dl>}
    {resource && shown.canOpen === false && <p className="pp-card-note" role="note">{t("workspace.people.cannotOpen", { name: shown.name })}</p>}
    <div className="pp-card-actions">
      {has("chat") && <a className="pp-action" href={`#/chat/dm/${encodeURIComponent(id)}`} aria-label={t("workspace.people.chat")} title={t("workspace.people.chat")}><MessagesSquare size={20}/></a>}
      {shown.email && <a className="pp-action" href={has("mail") ? `#/mail/compose?to=${encodeURIComponent(shown.email)}` : `mailto:${shown.email}`}
        aria-label={t("workspace.people.mail")} title={t("workspace.people.mail")}><Mail size={20}/></a>}
      {has("meet") && <a className="pp-action" href={`#/meet/new?with=${encodeURIComponent(id)}`} aria-label={t("workspace.people.meet")} title={t("workspace.people.meet")}><Video size={20}/></a>}
      {has("calendar") && <a className="pp-action" href={`#/calendar/new?with=${encodeURIComponent(id)}`} aria-label={t("workspace.people.schedule")} title={t("workspace.people.schedule")}><CalendarDays size={20}/></a>}
    </div>
  </div>, document.body);
}
