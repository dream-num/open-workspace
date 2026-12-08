import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { AddressBookCard } from "@open-workspace/core/address-book";
import type { DirectoryCard, DirectoryEntry } from "@open-workspace/core/people";
import { useSession } from "../account";
import { callCapability } from "../capabilities";
import { useLocale, useT } from "../i18n";
import { CalendarDays, Copy, UserPlus } from "../ui/icons";
import { personActions, personSections } from "./actions";
import { forgetCards, readCard } from "./directory";
import { GroupCard } from "./GroupCard";
import { Avatar } from "./PeoplePicker";
import { loadSkinPart } from "../interface";

void loadSkinPart("people");

export {
  personActions,
  personSections,
  registerPersonAction,
  registerPersonSection,
  type PersonAction,
  type PersonCardSection,
} from "./actions";

export type RichPersonCard = DirectoryCard | AddressBookCard;

/** The card's content, for a directory or address-book card already read. */
export function PersonCard({ card }: { card: RichPersonCard }) {
  const t = useT();
  const locale = useLocale();
  const servicesOff = useSession()?.servicesOff;
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  const time = card.timeZone ? (() => {
    try { return new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: card.timeZone }).format(now); } catch { return undefined; }
  })() : undefined;
  const source = "source" in card ? card.source : undefined;
  const bio = "bio" in card && typeof card.bio === "string" && card.bio.trim() ? card.bio.trim() : undefined;
  const organizationName = "organizationName" in card && typeof card.organizationName === "string" && card.organizationName.trim()
    ? card.organizationName.trim()
    : undefined;
  const company = "company" in card ? card.company : undefined;
  const phone = "phone" in card ? card.phone : ("phones" in card && card.phones?.[0]?.value ? card.phones[0].value : undefined);
  const contactId = "contactId" in card ? card.contactId : undefined;
  const inPersonalContacts = "inPersonalContacts" in card ? card.inPersonalContacts : undefined;
  const offered = card.kind === "label" ? [] : personActions(card as DirectoryCard, servicesOff);
  const sections = card.kind === "label" ? [] : personSections(card as DirectoryCard, servicesOff);

  async function promoteOther() {
    if (!contactId || adding || added) return;
    setAdding(true);
    try {
      await callCapability("contacts.other.promote", { id: contactId });
      forgetCards();
      setAdded(true);
    } catch {
      /* Leave button available on transient error. */
    } finally {
      setAdding(false);
    }
  }

  return <div className="pc-card">
    <div className="pc-head">
      <Avatar entry={card} size={64}/>
      <div className="pc-names">
        <strong className="pc-name">{card.name}</strong>
        {source && <span className={`pp-badge source-${source}`}>{t(`workspace.people.source.${source}`)}</span>}
        {card.kind === "person" && card.title && <span className="pc-line pc-title">{card.title}</span>}
        {card.reading && <span className="pc-line">{card.reading}</span>}
        {card.kind === "agent" && <span className="pc-line">{t("workspace.people.agentOf", { name: card.ofName ?? "" })}</span>}
        {card.guest && <span className="pc-mark">{t("workspace.people.guest")}</span>}
        {card.email && <span className="pc-line">{card.email}</span>}
      </div>
    </div>
    {bio && <p className="pc-bio">{bio}</p>}
    {card.kind === "group" && <p className="pc-line">{[card.description, t("workspace.people.members", { count: card.memberCount ?? 0 })].filter(Boolean).join(" · ")}</p>}
    {card.kind === "label" && <p className="pc-line">{t("workspace.people.labelContacts", { count: card.memberCount ?? 0 })}</p>}
    {card.kind === "person" && <ul className="pc-facts">
      {organizationName
        ? <li>{t("workspace.people.organization", { organization: organizationName })}</li>
        : company && <li>{t("workspace.people.company", { company })}</li>}
      {phone && <li>{t("workspace.people.phone", { phone })}</li>}
      {card.departmentPath && <li>{t("workspace.people.department", { department: card.departmentPath })}</li>}
      {card.manager && <li><ReportsTo manager={card.manager}/></li>}
      {card.directReportCount !== undefined && card.directReportCount > 0 && <li>{t("workspace.people.directReports", { count: card.directReportCount })}</li>}
      {time && <li>{t("workspace.people.localTime", { time })}</li>}
      {(!source || source === "directory") && <li className="pc-unavailable" title={t("workspace.people.availabilityReason")}><CalendarDays size={16}/>{t("workspace.people.availabilityUnavailable")}</li>}
      {card.groups && card.groups.length > 0 && <li><InGroups groups={card.groups}/></li>}
    </ul>}
    {sections.length > 0 && <div className="pc-sections">
      {sections.map((section) => <section.Component key={section.id} card={card as DirectoryCard}/>)}
    </div>}
    {(offered.length > 0 || card.email || (source === "other" && contactId && !inPersonalContacts)) && <div className="pc-actions">
      {offered.map((action) => {
        const Icon = action.icon;
        return <button key={action.id} type="button" className="pc-action" onClick={() => action.run(card as DirectoryCard)}>{Icon && <Icon size={18}/>}{t(action.label)}</button>;
      })}
      {source === "other" && contactId && !inPersonalContacts && <button type="button" className="pc-action" disabled={adding || added} onClick={() => void promoteOther()}>
        <UserPlus size={18}/>{added ? t("workspace.people.addedToContacts") : t("workspace.people.addToContacts")}</button>}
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
function CardOf({ card }: { card: RichPersonCard }) {
  return card.kind === "group" ? <GroupCard card={card as DirectoryCard} name={(member) => <PersonName id={member.id} entry={member}/>}/> : <PersonCard card={card}/>;
}

const OPEN_AFTER = 400;
const CARD_WIDTH = 320;

function placeUnder(trigger: HTMLElement): CSSProperties {
  const name = trigger.getBoundingClientRect();
  const width = Math.min(CARD_WIDTH, window.innerWidth - 16);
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
 * A name that shows its card on click, hover, and focus. `entry` is what the place already knows, drawn as it is until the
 * card is read; without it, the name is drawn from the id when read.
 */
export function PersonName({ id, entry, className = "", style, children }: {
  id: string; entry?: Pick<DirectoryEntry, "name">; className?: string; style?: CSSProperties; children?: ReactNode;
}) {
  const t = useT();
  const popup = useId();
  const [card, setCard] = useState<RichPersonCard | null | undefined>();
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const holder = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLSpanElement>(null);
  const pinned = useRef(false);
  const pointerDown = useRef(false);
  const [place, setPlace] = useState<CSSProperties>();
  const shown = open && Boolean(card);
  useLayoutEffect(() => {
    if (!shown || !trigger.current) return;
    const measure = () => { if (trigger.current) setPlace(placeUnder(trigger.current)); };
    measure();
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => { window.removeEventListener("scroll", measure, true); window.removeEventListener("resize", measure); };
  }, [shown]);
  useEffect(() => {
    let live = true;
    void readCard(id).then((found) => { if (live) setCard(found ?? null); });
    return () => { live = false; clearTimeout(timer.current); };
  }, [id]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (holder.current && !holder.current.contains(event.target as Node)) {
        clearTimeout(timer.current);
        pinned.current = false;
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);
  const later = (next: boolean, wait: number) => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(next), wait); };
  const close = (event: { key: string; stopPropagation(): void }) => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation();
    clearTimeout(timer.current);
    pinned.current = false;
    setOpen(false);
  };
  const leaveBlur = (relatedTarget: EventTarget | null) => {
    if (relatedTarget && holder.current?.contains(relatedTarget as Node)) return;
    if (pinned.current && !relatedTarget) return;
    pinned.current = false;
    later(false, CLOSE_AFTER);
  };
  const name = card?.name ?? entry?.name ?? (card === null ? t("workspace.people.unknown") : "…");
  return <span ref={holder} className={`pc-holder${className ? ` ${className}` : ""}`} style={style}
    onMouseEnter={() => { if (!pinned.current) later(true, OPEN_AFTER); }}
    onMouseLeave={() => { if (!pinned.current) later(false, CLOSE_AFTER); }}>
    <span ref={trigger} role="button" className="pc-trigger" tabIndex={0} aria-haspopup="dialog" aria-expanded={open && Boolean(card)} aria-controls={open && card ? popup : undefined}
      onPointerDown={() => { pointerDown.current = true; }}
      onClick={(event) => {
        event.stopPropagation();
        pointerDown.current = false;
        clearTimeout(timer.current);
        setOpen((was) => {
          const next = !was;
          pinned.current = next;
          return next;
        });
      }}
      onFocus={() => {
        if (pointerDown.current) { pointerDown.current = false; return; }
        later(true, 0);
      }}
      onBlur={(event) => leaveBlur(event.relatedTarget)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          clearTimeout(timer.current);
          setOpen((was) => {
            const next = !was;
            pinned.current = next;
            return next;
          });
          return;
        }
        close(event);
      }}>
      {children ?? name}
    </span>
    {open && card && <span id={popup} role="dialog" aria-label={card.name} className={`pc-popup${place ? " placed" : ""}`} style={place}
      onClick={(event) => event.stopPropagation()}
      onMouseEnter={() => clearTimeout(timer.current)}
      onMouseLeave={() => { if (!pinned.current) later(false, CLOSE_AFTER); }}
      onFocus={() => clearTimeout(timer.current)}
      onBlur={(event) => leaveBlur(event.relatedTarget)}
      onKeyDown={(event) => close(event)}>
      <CardOf card={card}/>
    </span>}
  </span>;
}

/**
 * A compact inline avatar + name trigger that opens the person's full card on click, hover, or keyboard activation.
 */
export function PersonChip({ id, name, size = 24, className = "" }: { id: string; name?: string; size?: number; className?: string }) {
  const t = useT();
  const [card, setCard] = useState<RichPersonCard | null | undefined>();
  useEffect(() => {
    if (!id) { setCard(null); return; }
    let live = true;
    void readCard(id).then((found) => { if (live) setCard(found ?? null); });
    return () => { live = false; };
  }, [id]);
  const displayName = card?.name ?? name ?? (card === null ? t("workspace.people.unknown") : "…");
  const chipStyle = size !== 24 ? ({ "--pc-avatar-size": `${size}px` } as CSSProperties) : undefined;
  return <PersonName id={id} entry={name ? { name } : undefined} className={`pc-chip${className ? ` ${className}` : ""}`} style={chipStyle}>
    <Avatar entry={card ?? { kind: "person", id, name: name ?? "" }} size={size}/>
    <span className="pc-chip-name">{displayName}</span>
  </PersonName>;
}

/**
 * A mention drawn in a text: a pill with the name as it is now, read from the id (PAT-05), and the card on hover and
 * focus. Someone the reader may not find reads as an unknown person, never as the text that was kept.
 */
export function MentionChip({ id, me }: { id: string; me?: boolean }) {
  const t = useT();
  const [card, setCard] = useState<RichPersonCard | null | undefined>();
  useEffect(() => { let live = true; void readCard(id).then((found) => { if (live) setCard(found ?? null); }); return () => { live = false; }; }, [id]);
  const name = card?.name ?? (card === null ? t("workspace.people.unknown") : "…");
  return <PersonName id={id} className={`pc-mention${me ? " me" : ""}`}>@{name}</PersonName>;
}
