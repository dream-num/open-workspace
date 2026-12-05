import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { DirectoryCard, DirectoryEntry } from "@open-workspace/core/people";
import { useLocale, useT } from "../i18n";
import { CalendarDays, Copy } from "../ui/icons";
import { personActions } from "./actions";
import { readCard } from "./directory";
import { GroupCard } from "./GroupCard";
import { Avatar } from "./PeoplePicker";
import { loadSkinPart } from "../interface";

void loadSkinPart("people");

export { personActions, registerPersonAction, type PersonAction } from "./actions";

/*
 * The person card (PEO-002, PAT-03): wherever a person, group or agent is named, in a list, a message, a comment, a
 * to-do or an invitation, hovering or focusing the name shows the same card. It shows what the directory lets the
 * reader see of them (organization.people.get): picture, name, its reading, address, groups, their local time; an
 * agent names its person, a group says its size. The actions are the installed apps': each registers its own here
 * (message, mail, meet, schedule, files shared with me), so an app that is not installed or not allowed adds none.
 * Copying the address is the card's own.
 *
 * Free and busy come from the calendar with the reader's access (COM-07, PEO-051). The calendar offers no port for it
 * yet, so the card says so instead of guessing.
 */

/** The card's content, for a card already read. */
export function PersonCard({ card }: { card: DirectoryCard }) {
  const t = useT();
  const locale = useLocale();
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  const time = card.timeZone ? (() => {
    try { return new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: card.timeZone }).format(now); } catch { return undefined; }
  })() : undefined;
  const offered = personActions(card);
  return <div className="pc-card">
    <div className="pc-head">
      <Avatar entry={card} size={64}/>
      <div className="pc-names">
        <strong className="pc-name">{card.name}</strong>
        {card.kind === "person" && card.title && <span className="pc-line pc-title">{card.title}</span>}
        {card.reading && <span className="pc-line">{card.reading}</span>}
        {card.kind === "agent" && <span className="pc-line">{t("workspace.people.agentOf", { name: card.ofName ?? "" })}</span>}
        {card.guest && <span className="pc-mark">{t("workspace.people.guest")}</span>}
        {card.email && <span className="pc-line">{card.email}</span>}
      </div>
    </div>
    {card.kind === "group" && <p className="pc-line">{[card.description, t("workspace.people.members", { count: card.memberCount ?? 0 })].filter(Boolean).join(" · ")}</p>}
    {card.kind === "person" && <ul className="pc-facts">
      {card.departmentPath && <li>{t("workspace.people.department", { department: card.departmentPath })}</li>}
      {card.manager && <li><ReportsTo manager={card.manager}/></li>}
      {card.directReportCount !== undefined && card.directReportCount > 0 && <li>{t("workspace.people.directReports", { count: card.directReportCount })}</li>}
      {time && <li>{t("workspace.people.localTime", { time })}</li>}
      <li className="pc-unavailable" title={t("workspace.people.availabilityReason")}><CalendarDays size={16}/>{t("workspace.people.availabilityUnavailable")}</li>
      {card.groups && card.groups.length > 0 && <li><InGroups groups={card.groups}/></li>}
    </ul>}
    {(offered.length > 0 || card.email) && <div className="pc-actions">
      {offered.map((action) => {
        const Icon = action.icon;
        return <button key={action.id} type="button" className="pc-action" onClick={() => action.run(card)}>{Icon && <Icon size={18}/>}{t(action.label)}</button>;
      })}
      {card.email && <button type="button" className="pc-action" onClick={() => { void navigator.clipboard?.writeText(card.email!).then(() => setCopied(true), () => undefined); }}>
        <Copy size={18}/>{copied ? t("workspace.people.copied") : t("workspace.people.copyEmail")}</button>}
    </div>}
  </div>;
}

/** "Reports to Ada Lovelace", with the manager's name showing their own person card (BP51; DEP-024). */
function ReportsTo({ manager }: { manager: { id: string; name: string } }) {
  const t = useT();
  const [before, after = ""] = t("workspace.people.reportsTo", { manager: "\u0000" }).split("\u0000");
  return <>{before}<PersonName id={manager.id} entry={manager}/>{after}</>;
}

/** "In Sales, Support", each group's name showing the group's card (PEO-009), placed where the language puts the list. */
function InGroups({ groups }: { groups: { id: string; name: string }[] }) {
  const t = useT();
  const [before, after = ""] = t("workspace.people.inGroups", { groups: "\u0000" }).split("\u0000");
  return <>{before}{groups.map((group, index) => <span key={group.id}>{index > 0 && ", "}<PersonName id={group.id} entry={group}/></span>)}{after}</>;
}

/** A card read for a name: the group card for a group, the person card for everyone else; names in it show their own. */
function CardOf({ card }: { card: DirectoryCard }) {
  return card.kind === "group" ? <GroupCard card={card} name={(member) => <PersonName id={member.id} entry={member}/>}/> : <PersonCard card={card}/>;
}

const OPEN_AFTER = 400;
const CARD_WIDTH = 320;

/**
 * Where a card goes: under its name, inside the window. It is placed as `position: fixed`, so that a list that scrolls
 * or a cell that clips its text (a share dialog's people, a table) does not cut it off. An ancestor with a transform,
 * as a dialog centred with `translate` has, holds fixed descendants itself: the card is then placed within that one.
 */
function placeUnder(trigger: HTMLElement): CSSProperties {
  const name = trigger.getBoundingClientRect();
  const width = Math.min(CARD_WIDTH, window.innerWidth - 16);
  // The card starts where the name starts: its left edge, or its right one in a right-to-left page.
  const start = getComputedStyle(trigger).direction === "rtl" ? name.right - width : name.left;
  let left = Math.min(Math.max(8, start), window.innerWidth - width - 8);
  let top = name.bottom + 4;
  for (let node = trigger.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.transform !== "none" || (style.translate && style.translate !== "none") || style.filter !== "none" || style.perspective !== "none") {
      const box = node.getBoundingClientRect();
      left -= box.left + node.clientLeft - node.scrollLeft;
      top -= box.top + node.clientTop - node.scrollTop;
      break;
    }
  }
  return { top, left, width };
}
const CLOSE_AFTER = 200;

/**
 * A name that shows its card on hover and on focus. `entry` is what the place already knows, drawn as it is until the
 * card is read; without it, the name is drawn from the id when read.
 */
export function PersonName({ id, entry, className = "", children }: { id: string; entry?: Pick<DirectoryEntry, "name">; className?: string; children?: ReactNode }) {
  const t = useT();
  const popup = useId();
  const [card, setCard] = useState<DirectoryCard | null | undefined>();
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const trigger = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<CSSProperties>();
  const shown = open && Boolean(card);
  useLayoutEffect(() => {
    if (!shown || !trigger.current) return;
    const measure = () => { if (trigger.current) setPlace(placeUnder(trigger.current)); };
    measure();
    // The name moves when what holds it scrolls or the window changes size; the card follows it.
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => { window.removeEventListener("scroll", measure, true); window.removeEventListener("resize", measure); };
  }, [shown]);
  useEffect(() => {
    let live = true;
    void readCard(id).then((found) => { if (live) setCard(found ?? null); });
    return () => { live = false; clearTimeout(timer.current); };
  }, [id]);
  const later = (next: boolean, wait: number) => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(next), wait); };
  // A card opened from a name inside another card closes alone: Escape stops at the innermost open one.
  const close = (event: { key: string; stopPropagation(): void }) => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation();
    clearTimeout(timer.current);
    setOpen(false);
  };
  const name = card?.name ?? entry?.name ?? (card === null ? t("workspace.people.unknown") : "…");
  return <span className={`pc-holder ${className}`} onMouseEnter={() => later(true, OPEN_AFTER)} onMouseLeave={() => later(false, CLOSE_AFTER)}>
    <span ref={trigger} role="button" className="pc-trigger" tabIndex={0} aria-haspopup="dialog" aria-expanded={open && Boolean(card)} aria-controls={open && card ? popup : undefined}
      onFocus={() => later(true, 0)} onBlur={() => later(false, CLOSE_AFTER)} onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); clearTimeout(timer.current); setOpen((was) => !was); return; }
        close(event);
      }}>
      {children ?? name}
    </span>
    {/* Tabbing from the name into the card's actions keeps it open; leaving both closes it. */}
    {open && card && <span id={popup} role="dialog" aria-label={card.name} className={`pc-popup${place ? " placed" : ""}`} style={place} onMouseEnter={() => clearTimeout(timer.current)} onMouseLeave={() => later(false, CLOSE_AFTER)}
      onFocus={() => clearTimeout(timer.current)} onBlur={() => later(false, CLOSE_AFTER)} onKeyDown={(event) => close(event)}>
      <CardOf card={card}/>
    </span>}
  </span>;
}

/**
 * A mention drawn in a text: a pill with the name as it is now, read from the id (PAT-05), and the card on hover and
 * focus. Someone the reader may not find reads as an unknown person, never as the text that was kept.
 */
export function MentionChip({ id, me }: { id: string; me?: boolean }) {
  const t = useT();
  const [card, setCard] = useState<DirectoryCard | null | undefined>();
  useEffect(() => { let live = true; void readCard(id).then((found) => { if (live) setCard(found ?? null); }); return () => { live = false; }; }, [id]);
  const name = card?.name ?? (card === null ? t("workspace.people.unknown") : "…");
  return <PersonName id={id} className={`pc-mention${me ? " me" : ""}`}>@{name}</PersonName>;
}
