import { displayDate } from "../model";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import type { AddressBookCard } from "@open-workspace/core/address-book";
import type { DirectoryCard, DirectoryEntry } from "@open-workspace/core/people";
import { useSession } from "../account";
import { AgentAvatar } from "../AgentAvatar";
import { callCapability } from "../capabilities";
import { useLocale, useT } from "../i18n";
import { CalendarDays, Check, Copy, UserPlus } from "../ui/icons";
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
export function PersonCard({ card, onOpenPerson }: { card: RichPersonCard; onOpenPerson?: (id: string) => void }) {
  const t = useT();
  const locale = useLocale();
  const servicesOff = useSession()?.servicesOff;
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  const [available, setAvailable] = useState<Record<string, boolean>>({});
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  const isDeparted = card.kind === "person" && card.memberState === "departed";
  const isErased = card.kind === "person" && card.memberState === "erased";
  const isFormer = isDeparted || isErased;
  const displayName = isErased && (!card.name.trim() || card.name === "Former user")
    ? t("workspace.people.deletedUser")
    : card.name;
  const departedDate = isDeparted && card.departedAt !== undefined ? (() => {
    try { return displayDate(card.departedAt, locale, { dateStyle: "medium" }); } catch { return undefined; }
  })() : undefined;
  const time = !isFormer && card.timeZone ? (() => {
    try { return new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: card.timeZone }).format(now); } catch { return undefined; }
  })() : undefined;
  const source = "source" in card ? card.source : undefined;
  const bio = !isErased && "bio" in card && typeof card.bio === "string" && card.bio.trim() ? card.bio.trim() : undefined;
  const organizationName = "organizationName" in card && typeof card.organizationName === "string" && card.organizationName.trim()
    ? card.organizationName.trim()
    : undefined;
  const company = !isErased && "company" in card ? card.company : undefined;
  const phone = !isFormer
    ? ("phone" in card ? card.phone : ("phones" in card && card.phones?.[0]?.value ? card.phones[0].value : undefined))
    : undefined;
  const email = !isErased ? card.email : undefined;
  const contactId = "contactId" in card ? card.contactId : undefined;
  const inPersonalContacts = "inPersonalContacts" in card ? card.inPersonalContacts : undefined;
  const offered = card.kind === "label" ? [] : personActions(card as DirectoryCard, servicesOff);
  const asyncKey = offered.filter((action) => action.available).map((action) => action.id).join(",");
  useEffect(() => {
    if (card.kind === "label" || !asyncKey) { setAvailable({}); return; }
    let live = true;
    setAvailable({});
    const asyncActions = personActions(card as DirectoryCard, servicesOff).filter((action) => action.available);
    for (const action of asyncActions) {
      void action.available!(card as DirectoryCard)
        .then((ok) => { if (live) setAvailable((prev) => ({ ...prev, [action.id]: ok })); })
        .catch(() => { if (live) setAvailable((prev) => ({ ...prev, [action.id]: false })); });
    }
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, card.kind, card.memberState, asyncKey]);
  const visibleActions = offered.filter((action) => !action.available || available[action.id] === true);
  const sections = card.kind === "label" ? [] : personSections(card as DirectoryCard, servicesOff);

  const agentOwner: AgentOwnerBadge | undefined = card.kind === "agent"
    ? (card.organizationAgent
      ? { kind: "organization", ...(organizationName ? { name: organizationName } : {}) }
      : card.of
        ? {
            kind: "person",
            id: card.of,
            ...(card.ofName ? { name: card.ofName } : {}),
            ...(card.ofPicture ? { picture: card.ofPicture } : {}),
            ...(card.ofState ? { state: card.ofState } : {}),
          }
        : undefined)
    : undefined;
  const ownerDeparted = card.kind === "agent" && card.ofState === "departed";
  const ownerErased = card.kind === "agent" && card.ofState === "erased";
  const ownerFormer = ownerDeparted || ownerErased;
  const ownerName = ownerErased
    ? t("workspace.people.deletedUser")
    : (card.ofName ?? "");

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

  return <div className="pc-card" data-member-state={card.memberState}>
    <div className="pc-head">
      {card.kind === "agent"
        ? <AgentAvatar agentId={card.id} agentName={card.name} face={card.face} size={64} owner={agentOwner}/>
        : <Avatar entry={card} size={64}/>}
      <div className="pc-names">
        <strong className="pc-name">{displayName}</strong>
        {isFormer && <span className="pc-mark pc-departed" data-testid="person-card-status">
          {t(isErased ? "workspace.people.deletedUser" : "workspace.people.formerMember")}
        </span>}
        {!isFormer && source && <span className={`pp-badge source-${source}`}>{t(`workspace.people.source.${source}`)}</span>}
        {card.kind === "agent" && <span className="pc-mark">{t("workspace.people.aiBadge")}</span>}
        {card.kind === "person" && !isErased && card.title && <span className="pc-line pc-title">{card.title}</span>}
        {!isErased && card.reading && <span className="pc-line">{card.reading}</span>}
        {card.kind === "agent" && (card.organizationAgent
          ? <span className="pc-line">{organizationName ? t("workspace.people.organizationAgentOf", { organization: organizationName }) : t("workspace.people.organizationAgent")}</span>
          : card.of
            ? <span className="pc-line pc-owner-row">
                <AgentOwnerReference ownerId={card.of} ownerName={ownerName} former={ownerFormer} onOpenPerson={onOpenPerson}/>
                {ownerFormer && <span className="pc-mark pc-departed">{t(ownerErased ? "workspace.people.deletedUser" : "workspace.people.formerMember")}</span>}
              </span>
            : <span className="pc-line">{t("workspace.people.agentOf", { name: card.ofName ?? "" })}</span>)}
        {card.guest && !isErased && <span className="pc-mark">{t("workspace.people.guest")}</span>}
        {email && <span className="pc-line">{email}</span>}
      </div>
    </div>
    {bio && <p className="pc-bio">{bio}</p>}
    {card.kind === "group" && <p className="pc-line">{[card.description, t("workspace.people.members", { count: card.memberCount ?? 0 })].filter(Boolean).join(" · ")}</p>}
    {card.kind === "label" && <p className="pc-line">{t("workspace.people.labelContacts", { count: card.memberCount ?? 0 })}</p>}
    {card.kind === "person" && <ul className="pc-facts">
      {departedDate && <li data-testid="person-card-departed-date">{t("workspace.people.departedOn", { date: departedDate })}</li>}
      {!isErased && (organizationName
        ? <li>{t("workspace.people.organization", { organization: organizationName })}</li>
        : company && <li>{t("workspace.people.company", { company })}</li>)}
      {phone && <li>{t("workspace.people.phone", { phone })}</li>}
      {!isErased && card.departmentPath && <li>{t("workspace.people.department", { department: card.departmentPath })}</li>}
      {!isFormer && card.manager && <li><ReportsTo manager={card.manager}/></li>}
      {!isFormer && card.directReportCount !== undefined && card.directReportCount > 0 && <li>{t("workspace.people.directReports", { count: card.directReportCount })}</li>}
      {time && <li>{t("workspace.people.localTime", { time })}</li>}
      {!isFormer && (!source || source === "directory") && <li className="pc-unavailable" title={t("workspace.people.availabilityReason")}><CalendarDays size={16}/>{t("workspace.people.availabilityUnavailable")}</li>}
      {!isFormer && card.groups && card.groups.length > 0 && <li><InGroups groups={card.groups}/></li>}
    </ul>}
    {sections.length > 0 && <div className="pc-sections">
      {sections.map((section) => <section.Component key={section.id} card={card as DirectoryCard}/>)}
    </div>}
    {(visibleActions.length > 0 || (!isFormer && email) || (!isFormer && source === "other" && contactId && !inPersonalContacts)) && <div className="pc-actions">
      {visibleActions.map((action) => {
        const Icon = action.icon;
        const label = t(action.label);
        return <button key={action.id} type="button" className="pc-action" data-action-id={action.id}
          aria-label={Icon ? label : undefined} onClick={() => action.run(card as DirectoryCard)}>
          {Icon ? <Icon size={20}/> : label}
        </button>;
      })}
      {!isFormer && source === "other" && contactId && !inPersonalContacts && <button type="button" className="pc-action" disabled={adding || added} onClick={() => void promoteOther()}
        aria-label={added ? t("workspace.people.addedToContacts") : t("workspace.people.addToContacts")}>
        {added ? <Check size={20}/> : <UserPlus size={20}/>}
      </button>}
      {!isFormer && email && <button type="button" className="pc-action"
        aria-label={t("workspace.people.copyEmail")}
        onClick={() => { void navigator.clipboard?.writeText(email).then(() => setCopied(true), () => undefined); }}>
        {copied ? <Check size={20}/> : <Copy size={20}/>}
      </button>}
      <span className="sr-only" role="status">{copied ? t("workspace.people.copied") : ""}</span>
    </div>}
  </div>;
}

/** Interactive owner link inside a personal agent card (OFF-008): switches to or opens the owner's PersonCard. */
function AgentOwnerReference({ ownerId, ownerName, former, onOpenPerson }: {
  ownerId: string; ownerName: string; former: boolean; onOpenPerson?: (id: string) => void;
}) {
  const t = useT();
  const [before, after = ""] = t(former ? "workspace.people.formerAgentOf" : "workspace.people.agentOf", { name: "\u0000" }).split("\u0000");
  return <>
    {before}
    {onOpenPerson
      ? <button type="button" className="pc-owner-link" data-testid="agent-owner-link" onClick={() => onOpenPerson(ownerId)}>{ownerName}</button>
      : <PersonName id={ownerId} entry={{ name: ownerName }}/>}
    {after}
  </>;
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
  const [override, setOverride] = useState<RichPersonCard | null>(null);
  useEffect(() => { setOverride(null); }, [card.id]);
  const active = override ?? card;
  const openPerson = (personId: string) => {
    void readCard(personId).then((found) => {
      if (found) setOverride(found);
    });
  };
  return active.kind === "group"
    ? <GroupCard card={active as DirectoryCard} name={(member) => <PersonName id={member.id} entry={member}/>}/>
    : <PersonCard card={active} onOpenPerson={openPerson}/>;
}

const OPEN_AFTER = 400;
const CARD_WIDTH = 320;

function placeUnder(trigger: HTMLElement, popup?: HTMLElement | null): CSSProperties {
  const name = trigger.getBoundingClientRect();
  const width = Math.min(CARD_WIDTH, window.innerWidth - 16);
  const start = getComputedStyle(trigger).direction === "rtl" ? name.right - width : name.left;
  let left = Math.min(Math.max(8, start), window.innerWidth - width - 8);
  let top = name.bottom + 4;
  if (popup) {
    const height = popup.getBoundingClientRect().height;
    if (top + height > window.innerHeight - 8) {
      const above = name.top - height - 4;
      top = above >= 8 ? above : Math.max(8, window.innerHeight - height - 8);
    }
  }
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
export function PersonName({ id, entry, fallbackCard, className = "", style, children, fitViewport }: {
  fitViewport?: boolean;
  id: string; entry?: Pick<DirectoryEntry, "name">; fallbackCard?: RichPersonCard; className?: string; style?: CSSProperties; children?: ReactNode;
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
  const resolvedCard = card ?? fallbackCard;
  const panel = useRef<HTMLSpanElement>(null);
  const shown = open && Boolean(resolvedCard);
  useLayoutEffect(() => {
    if (!shown || !trigger.current) return;
    const measure = () => { if (trigger.current) setPlace(placeUnder(trigger.current, fitViewport ? panel.current : null)); };
    const resize = fitViewport && panel.current ? new ResizeObserver(measure) : undefined;
    if (panel.current) resize?.observe(panel.current);
    measure();
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      resize?.disconnect();
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [shown, fitViewport]);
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
    <span ref={trigger} role="button" className="pc-trigger" tabIndex={0} aria-haspopup="dialog" aria-expanded={open && Boolean(resolvedCard)} aria-controls={open && resolvedCard ? popup : undefined}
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
    {open && resolvedCard && <span ref={panel} id={popup} role="dialog" aria-label={resolvedCard.name || t("workspace.people.deletedUser")} className={`pc-popup${place ? " placed" : ""}`} style={place}
      onClick={(event) => event.stopPropagation()}
      onMouseEnter={() => clearTimeout(timer.current)}
      onMouseLeave={() => { if (!pinned.current) later(false, CLOSE_AFTER); }}
      onFocus={() => clearTimeout(timer.current)}
      onBlur={(event) => leaveBlur(event.relatedTarget)}
      onKeyDown={(event) => close(event)}>
      <CardOf card={resolvedCard}/>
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
