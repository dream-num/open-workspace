import { LoadingBar } from "../ui/LoadingBar";
import { displayDate } from "../model";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import type { AddressBookCard } from "@open-workspace/core/address-book";
import type { DirectoryCard, DirectoryEntry } from "@open-workspace/core/people";
import { currentSession, sessionScope, useSession } from "../account";
import { AgentAvatar } from "../AgentAvatar";
import { callCapability } from "../capabilities";
import { translateParts, useLocale, useT } from "../i18n";
import { UserText } from "../text";
import { ArrowLeft, CalendarDays, Check, ChevronRight, Clock3, Copy, UserPlus, Users } from "../ui/icons";
import { useComponent } from "../ui/useComponent";
import { personActions, personSections } from "./actions";
import { forgetCards, readCard } from "./directory";
import { GroupCard, groupDisplayName } from "./GroupCard";
import { Avatar } from "./DirectoryAvatar";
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

const DepartmentDetails = lazy(() => import("./DepartmentDetails"));
type Detail = { id: string; title: string; department?: string };

/** The card's content, for a directory or address-book card already read. */
export function PersonCard({ card, onOpenPerson, limited }: { limited?: boolean; card: RichPersonCard; onOpenPerson?: (id: string) => void }) {
  const t = useT();
  const locale = useLocale();
  // Use the confirmed session on first paint so an extra row cannot move a hovered name.
  const active = useSession(!limited);
  const session = limited ? undefined : active ?? currentSession();
  const servicesOff = session?.servicesOff;
  const [stack, setStack] = useState<Detail[]>([]);
  const detail = stack.at(-1);
  const opener = useRef<HTMLButtonElement>(null);
  const show = (button: HTMLButtonElement, next: Detail) => {
    opener.current = button;
    setStack([next]);
  };
  const back = () => {
    setStack(previous => previous.slice(0, -1));
    if (stack.length === 1) requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  };
  useEffect(() => { setStack([]); }, [card.id]);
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
    : card.kind === "group" ? groupDisplayName(card, t) : card.name;
  const departedDate = isDeparted && card.departedAt !== undefined ? (() => {
    try { return displayDate(card.departedAt, locale, { dateStyle: "medium" }); } catch { return undefined; }
  })() : undefined;
  const time = !isFormer && card.timeZone ? (() => {
    try { return new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: card.timeZone }).format(now); } catch { return undefined; }
  })() : undefined;
  const source = "source" in card ? card.source : undefined;
  const bio = !isErased && "bio" in card && typeof card.bio === "string" && card.bio.trim() ? card.bio.trim() : undefined;
  const title = card.kind === "person" && !isErased ? card.title?.trim() : undefined;
  const bioIncludesTitle = title && (bio === title || bio?.startsWith(`${title} · `));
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
  const offered = limited || card.kind === "label" ? [] : personActions(card as DirectoryCard, servicesOff);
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
  const sections = limited || card.kind === "label" ? [] : personSections(card as DirectoryCard, servicesOff);

  const inline = sections.filter(section => !section.detail);
  const directory = !limited && card.kind === "person" && (!source || source === "directory");
  const links = directory && session?.principal && session.principal.user.id !== card.id
    ? sections.flatMap(({ id, detail }) => detail ? [{ id, ...detail }] : []) : [];
  const selected = links.find(section => section.id === detail?.id);
  const SelectedSection = useComponent(selected?.load);
  const department = directory && card.departmentPath?.split("/").pop();
  const departmentId = directory && !isFormer && session?.principal?.workspace?.role !== "guest" ? card.departmentId : undefined;
  // Department sync creates two access groups per department. The department link already represents both.
  const groups = directory && !isFormer ? card.groups?.filter(group => !group.id.startsWith("dept-group:")) ?? [] : [];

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
        <div className="pc-heading">
          <strong className="pc-name"><UserText>{displayName}</UserText></strong>
          {isFormer && <span className="pc-mark pc-departed" data-testid="person-card-status">
            {t(isErased ? "workspace.people.deletedUser" : "workspace.people.formerMember")}
          </span>}
          {!isFormer && source && <span className={`pp-badge source-${source}`}>{t(`workspace.people.source.${source}`)}</span>}
          {card.kind === "agent" && <span className="pc-mark">{t("workspace.people.aiBadge")}</span>}
        </div>
        {title && <span className="pc-line pc-title"><UserText>{bioIncludesTitle ? bio : title}</UserText></span>}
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
        {email && <span className="pc-line pc-email" title={email}>{email}</span>}
      </div>
    </div>
    {bio && !bioIncludesTitle && <p className="pc-bio"><UserText>{bio}</UserText></p>}
    {card.kind === "group" && <p className="pc-line">{[card.description, t("workspace.people.members", { count: card.memberCount ?? 0 })].filter(Boolean).join(" · ")}</p>}
    {card.kind === "label" && <p className="pc-line">{t("workspace.people.labelContacts", { count: card.memberCount ?? 0 })}</p>}
    {card.kind === "person" && <ul className="pc-facts">
      {departedDate && <li data-testid="person-card-departed-date">{t("workspace.people.departedOn", { date: departedDate })}</li>}
      {!isErased && (organizationName
        ? <li className="pc-fact">{translateParts("workspace.people.organization", { organization: <UserText key="org">{organizationName}</UserText> })}</li>
        : company && <li className="pc-fact">{translateParts("workspace.people.company", { company: <UserText key="company">{company}</UserText> })}</li>)}
      {phone && <li className="pc-fact">{translateParts("workspace.people.phone", { phone: <bdi key="phone">{phone}</bdi> })}</li>}
      {!isErased && card.departmentPath && <li className="pc-fact">{translateParts("workspace.people.department", {
        department: departmentId && department
          ? <button key="department" type="button" className="pc-link" title={card.departmentPath} aria-expanded={!!detail?.department}
              onClick={event => show(event.currentTarget, { id: "department", title: department, department: departmentId })}>
              <UserText>{department}</UserText><ChevronRight size={16}/>
            </button>
          : <UserText key="department">{card.departmentPath}</UserText>,
      })}</li>}
      {!isFormer && card.manager && <li className="pc-fact">{translateParts("workspace.people.reportsTo", {
        manager: <PersonName key="manager" fitViewport id={card.manager.id} entry={card.manager}/>,
      })}</li>}
      {!isFormer && card.directReportCount !== undefined && card.directReportCount > 0 && <li className="pc-fact">
        {t("workspace.people.team")}<span>{t("workspace.people.directReports", { count: card.directReportCount })}</span>
      </li>}
      {links.map(section => <li className="pc-fact" key={section.id}>
        {t(section.title)}
        <button type="button" className="pc-link" aria-expanded={detail?.id === section.id}
          onClick={event => show(event.currentTarget, { id: section.id, title: t(section.title) })}>
          {t(section.action)}<ChevronRight size={16}/>
        </button>
      </li>)}
      {time && <li className="pc-time"><Clock3 size={16}/>{t("workspace.people.localTime", { time })}</li>}
      {!limited && !isFormer && (!source || source === "directory") && <li className="pc-unavailable" title={t("workspace.people.availabilityReason")}><CalendarDays size={16}/>{t("workspace.people.availabilityUnavailable")}</li>}
    </ul>}
    {inline.length > 0 && <div className="pc-sections">
      {inline.map((section) => <section.Component key={section.id} card={card as DirectoryCard}/>)}
    </div>}
    {(groups.length > 0 || visibleActions.length > 0 || (!isFormer && email) || (!isFormer && source === "other" && contactId && !inPersonalContacts)) && <div className="pc-actions">
      {visibleActions.map((action) => {
        const Icon = action.icon;
        const label = t(action.label);
        return <button key={action.id} type="button" className="pc-action" data-action-id={action.id}
          aria-label={Icon ? label : undefined} title={Icon ? label : undefined} onClick={() => action.run(card as DirectoryCard)}>
          {Icon ? <Icon size={20}/> : label}
        </button>;
      })}
      {!isFormer && source === "other" && contactId && !inPersonalContacts && <button type="button" className="pc-action" disabled={adding || added} onClick={() => void promoteOther()}
        aria-label={added ? t("workspace.people.addedToContacts") : t("workspace.people.addToContacts")}>
        {added ? <Check size={20}/> : <UserPlus size={20}/>}
      </button>}
      {groups.length > 0 && <button type="button" className="pc-action" aria-label={t("workspace.people.groups")} title={t("workspace.people.groups")}
        aria-expanded={detail?.id === "groups"} onClick={event => show(event.currentTarget, { id: "groups", title: t("workspace.people.groups") })}>
        <Users size={20}/>
      </button>}
      {!isFormer && email && <button type="button" className="pc-action"
        aria-label={t("workspace.people.copyEmail")} title={t(copied ? "workspace.people.copied" : "workspace.people.copyEmail")}
        onClick={() => { void navigator.clipboard?.writeText(email).then(() => setCopied(true), () => undefined); }}>
        {copied ? <Check size={20}/> : <Copy size={20}/>}
      </button>}
      <span className="sr-only" role="status">{copied ? t("workspace.people.copied") : ""}</span>
    </div>}
    {detail && <DetailPanel key={detail.department ?? detail.id} title={detail.title} back={back}>
      <Suspense fallback={<LoadingBar label={t("workspace.picker.loading")}/>}>
        {detail.department && <DepartmentDetails id={detail.department} organization={organizationName}
          open={child => setStack(previous => [...previous, { id: "department", title: child.name, department: child.id }])}/>}
        {detail.id === "groups" && groups.map(group => <PersonName key={group.id} className="pc-member" defer fitViewport id={group.id} entry={group}>
          <Avatar entry={{ ...group, kind: "group" }}/><UserText>{group.name}</UserText>
        </PersonName>)}
        {selected && (SelectedSection ? <SelectedSection key={card.id} card={card as DirectoryCard}/>
          : SelectedSection === null ? <span role="status">{t("workspace.people.failed")}</span> : <LoadingBar label={t("workspace.picker.loading")}/>)}
      </Suspense>
    </DetailPanel>}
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

/** A card read for a name: the group card for a group, the person card for everyone else; names in it show their own. */
function CardOf({ card, limited }: { card: RichPersonCard; limited?: boolean }) {
  const [override, setOverride] = useState<RichPersonCard | null>(null);
  useEffect(() => { setOverride(null); }, [card.id]);
  const active = override ?? card;
  const openPerson = (personId: string) => {
    void readCard(personId).then((found) => {
      if (found) setOverride(found);
    });
  };
  return active.kind === "group"
    ? <GroupCard card={active as DirectoryCard} name={(member, identity) =>
      <PersonName id={member.id} entry={member} className="pc-member" defer>{identity}</PersonName>}/>
    : <PersonCard card={active} limited={limited && !override} onOpenPerson={openPerson}/>;
}

/** Inspect the active option without consuming the Enter or Tab used to select it. */
export function inspectPerson(event: React.KeyboardEvent) {
  if (!event.altKey || event.key !== "Enter" || event.nativeEvent.isComposing) return false;
  const id = event.currentTarget.getAttribute("aria-activedescendant");
  const trigger = id && document.getElementById(id)?.querySelector<HTMLElement>(".pc-trigger");
  if (!trigger) return false;
  event.preventDefault();
  event.stopPropagation();
  trigger.focus();
  return true;
}

const OPEN_AFTER = 400;
const CARD_WIDTH = 320;

function placeUnder(trigger: HTMLElement, popup?: HTMLElement | null): CSSProperties {
  const name = (trigger.firstElementChild?.matches(".pp-avatar, .ch-avatar, .sh-avatar, .ct-avatar, .m-avatar") && trigger.childElementCount === 1
    ? trigger.firstElementChild : trigger).getBoundingClientRect();
  const width = Math.min(CARD_WIDTH, window.innerWidth - 16);
  const start = getComputedStyle(trigger).direction === "rtl" ? name.right - width : name.left;
  let left = Math.min(Math.max(8, start), window.innerWidth - width - 8);
  let top = name.bottom + 4;
  if (popup) {
    const height = popup.getBoundingClientRect().height;
    if (top + height > window.innerHeight - 8) {
      const above = name.top - height - 4;
      const bottomLimit = Math.max(8, window.innerHeight - height - 8);
      top = above >= 8 ? Math.min(above, bottomLimit) : bottomLimit;
    }
  }
  if (popup && typeof popup.showPopover === "function" && popup.matches(":popover-open")) return { left, top, width };
  return fixedPosition(trigger, left, top, width);
}

function fixedPosition(trigger: HTMLElement, left: number, top: number, width: number): CSSProperties {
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

/** Keep the detail inside the hover target and switch views in place when neither side fits. */
function DetailPanel({ title, back, children }: { title: string; back: () => void; children: ReactNode }) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const node = panel.current!;
    const anchor = node.parentElement!;
    const measure = () => {
      const box = anchor.getBoundingClientRect();
      const right = box.right + 8;
      const left = box.left - CARD_WIDTH - 8;
      const fitsRight = right + CARD_WIDTH <= window.innerWidth - 8;
      if (!fitsRight && left < 8) { setPlace(undefined); return; }
      const x = fitsRight && (left < 8 || getComputedStyle(anchor).direction !== "rtl") ? right : left;
      const y = Math.max(8, Math.min(box.top, window.innerHeight - box.height - 8));
      setPlace({ ...fixedPosition(node, x, y, CARD_WIDTH), maxHeight: window.innerHeight - y - 8 });
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(anchor);
    const position = new MutationObserver(measure);
    if (anchor.parentElement) position.observe(anchor.parentElement, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    node.focus({ preventScroll: true });
    return () => {
      resize.disconnect();
      position.disconnect();
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, []);
  return <div ref={panel} className={`pc-detail${place ? " pc-card placed" : ""}`} style={place} role="dialog" aria-label={title} tabIndex={-1}
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); back(); } }}>
    <div className="pc-heading">
      <button type="button" className="pc-action" aria-label={t("workspace.back")} onClick={back}><ArrowLeft size={18}/></button>
      <strong className="pc-name"><UserText>{title}</UserText></strong>
    </div>
    {children}
  </div>;
}

const CLOSE_AFTER = 200;

/**
 * A name that shows its card on click, hover, and focus. `entry` is what the place already knows, drawn as it is until the
 * card is read; without it, the name is drawn from the id when read.
 */
interface PersonNameProps {
  /** A surrounding row owns focus and activation, for example a picker option. */
  embedded?: boolean;
  fitViewport?: boolean;
  defer?: boolean;
  id: string;
  label?: string;
  entry?: Pick<DirectoryEntry, "name" | "picture" | "email">;
  fallbackCard?: RichPersonCard;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  chip?: { size: number; avatarOnly?: boolean };
}

export function PersonName(props: PersonNameProps) {
  // A public booking page only publishes a host name. Never start a workspace session for it.
  const active = useSession(Boolean(props.id));
  const scope = props.id ? sessionScope(active ?? currentSession()) : "";
  return <PersonTrigger key={JSON.stringify([scope, props.id])} {...props}/>;
}

function PersonTrigger({ id, entry, label, embedded, fallbackCard, className = "", style, children, fitViewport = true, defer, chip }: PersonNameProps) {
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
  // A chat agent can be absent from the directory. Its message already identifies
  // the owner, whose full profile still requires a separate authorized lookup.
  const profile = card === undefined || (!card && fallbackCard?.kind === "agent") ? fallbackCard : card;
  // An address or a snapshot is enough for a preview, never for directory actions.
  const resolvedCard = profile ?? (open && entry ? { kind: "person" as const, id, name: entry.name, picture: entry.picture, email: entry.email } : undefined);
  const panel = useRef<HTMLSpanElement>(null);
  const shown = open && Boolean(resolvedCard);
  useLayoutEffect(() => {
    if (!shown || !trigger.current) return;
    // The top layer escapes clipped rows and transformed dialogs while retaining
    // focus containment and the DOM relationship to the trigger.
    const element = panel.current;
    if (fitViewport && element?.isConnected && typeof element.showPopover === "function" && !element.matches(":popover-open")) element.showPopover();
    const measure = () => { if (trigger.current) setPlace(placeUnder(trigger.current, fitViewport ? element : null)); };
    const resize = fitViewport && panel.current ? new ResizeObserver(measure) : undefined;
    if (panel.current) resize?.observe(panel.current);
    measure();
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      if (element?.isConnected && element.hidePopover && element.matches(":popover-open")) element.hidePopover();
      resize?.disconnect();
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [shown, fitViewport]);
  useEffect(() => {
    if (!embedded) return;
    const action = holder.current?.closest<HTMLElement>("button, a, [role=option], [role=button]");
    if (!action) return;
    const focus = () => {
      if (action.matches(":focus-visible")) timer.current = setTimeout(() => setOpen(true), OPEN_AFTER);
    };
    const blur = () => { clearTimeout(timer.current); setOpen(false); };
    action.addEventListener("focus", focus);
    action.addEventListener("blur", blur);
    return () => {
      action.removeEventListener("focus", focus);
      action.removeEventListener("blur", blur);
    };
  }, [embedded]);
  const shouldRead = !defer || !entry || open;
  useEffect(() => () => clearTimeout(timer.current), [id]);
  useEffect(() => {
    if (!shouldRead || !id) return;
    let live = true;
    void readCard(id).then((found) => { if (live) setCard(found ?? null); });
    return () => { live = false; };
  }, [id, shouldRead, open]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (holder.current && !holder.current.contains(event.target as Node)) {
        clearTimeout(timer.current);
        pinned.current = false;
        setOpen(false);
      }
    };
    // A hovered card does not own focus. Dismiss it before a combobox or
    // enclosing dialog processes Escape, even when the input still has focus.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || panel.current?.querySelector(".pc-popup, .pc-detail:focus-within")) return;
      event.preventDefault();
      event.stopPropagation();
      clearTimeout(timer.current);
      pinned.current = false;
      setOpen(false);
      if (holder.current?.contains(document.activeElement)) {
        holder.current.closest('[role="listbox"]')?.parentElement?.closest(".pp-field, .sh-add, .ss-add-people")
          ?.querySelector<HTMLInputElement>('[role="combobox"]')?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", escape, true);
    };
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
  const cardName = resolvedCard?.kind === "group" ? groupDisplayName(resolvedCard, t) : resolvedCard?.name;
  const name = cardName ?? entry?.name ?? (card === null || !id ? t("workspace.people.unknown") : "…");
  return <span ref={holder} className={`pc-holder${className ? ` ${className}` : ""}`} style={style}
    onMouseEnter={() => { if (!pinned.current) later(true, OPEN_AFTER); }}
    onMouseLeave={() => { if (!pinned.current) later(false, CLOSE_AFTER); }}>
    <span ref={trigger} role={embedded ? "img" : "button"} className="pc-trigger" aria-label={label ?? (embedded || chip?.avatarOnly ? name : undefined)}
      tabIndex={embedded ? undefined : 0} aria-haspopup={embedded ? undefined : "dialog"} aria-expanded={embedded ? undefined : shown} aria-controls={open && resolvedCard ? popup : undefined}
      onMouseDown={(event) => {
        if (trigger.current?.closest('[role="option"]')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerDown={() => { pointerDown.current = true; }}
      onClick={(event) => {
        // Keep the row's default action on its text. A tap on the picture
        // inspects the person without activating the surrounding link.
        if (embedded && !chip?.avatarOnly && trigger.current?.closest("button, a") &&
          !(event.target as Element).closest(".pp-avatar")) return;
        event.preventDefault();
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
          event.stopPropagation();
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
      {chip ? <>
        <Avatar entry={profile ?? { ...entry, kind: "person", id, name }} size={chip.size}/>
        {!chip.avatarOnly && <span className="pc-chip-name" dir="auto">{name}</span>}
      </> : children ?? name}
    </span>
    {open && resolvedCard && <span ref={panel} popover={fitViewport ? "manual" : undefined} id={popup} role="dialog" aria-label={cardName || t("workspace.people.deletedUser")} className={`pc-popup${place ? " placed" : ""}`} style={place ?? { visibility: "hidden" }}
      onMouseDown={(event) => {
        event.stopPropagation();
        if (!(event.target as Element).closest("button, a, input, [tabindex]")) event.preventDefault();
      }}
      onPointerDownCapture={() => {
        // Opening a detail can move the card out from under the pointer on narrow screens.
        clearTimeout(timer.current);
        pinned.current = true;
      }}
      onClick={event => {
        event.stopPropagation();
        const link = (event.target as Element).closest("a");
        if (link && !event.currentTarget.contains(link)) event.preventDefault();
      }}
      onMouseEnter={() => clearTimeout(timer.current)}
      onFocus={() => clearTimeout(timer.current)}
      onBlur={(event) => leaveBlur(event.relatedTarget)}
      onKeyDown={(event) => close(event)}>
      {profile ? <CardOf card={profile} limited={!card && profile.kind === "agent"}/> : <PersonCard card={resolvedCard} limited/>}
    </span>}
  </span>;
}

/**
 * A compact inline avatar + name trigger that opens the person's full card on click, hover, or keyboard activation.
 */
export function PersonChip({ id = "", name, picture, email, size = 24, className = "", avatarOnly, defer, embedded }: {
  id?: string; name?: string; picture?: string; email?: string; size?: number; className?: string; avatarOnly?: boolean; defer?: boolean; embedded?: boolean;
}) {
  const entry = name || email ? { name: name || email!, picture, email } : undefined;
  const chipStyle = size !== 24 ? ({ "--pc-avatar-size": `${size}px` } as CSSProperties) : undefined;
  return <PersonName id={id} entry={entry} defer={defer} embedded={embedded} chip={{ size, avatarOnly }}
    className={["pc-chip", avatarOnly && "pc-face", className].filter(Boolean).join(" ")} style={chipStyle}/>;
}

/**
 * A mention drawn in a text: a pill with the name as it is now, read from the id (PAT-05), and the card on hover and
 * focus. Someone the reader may not find reads as an unknown person, never as the text that was kept.
 */
export function MentionChip({ id, me }: { id: string; me?: boolean }) {
  const t = useT();
  const [card, setCard] = useState<RichPersonCard | null | undefined>();
  useEffect(() => { let live = true; void readCard(id).then((found) => { if (live) setCard(found ?? null); }); return () => { live = false; }; }, [id]);
  const name = card?.kind === "group" ? groupDisplayName(card, t) : card?.name ?? (card === null ? t("workspace.people.unknown") : "…");
  return <PersonName id={id} fitViewport className={`pc-mention${me ? " me" : ""}`}>
    <Avatar entry={card ?? { kind: "person", id, name }} size={16}/>@{name}
  </PersonName>;
}
