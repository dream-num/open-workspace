import { useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { DirectoryCard, DirectoryEntry } from "@open-workspace/core/people";
import { useLocale, useT } from "../i18n";
import { CalendarDays, Copy } from "../ui/icons";
import { readCard } from "./directory";
import { Avatar } from "./PeoplePicker";
import "./people.css";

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

/** An action an app puts on the card. */
export interface PersonAction {
  id: string;
  /** The label, a message id of the app's catalog. */
  label: string;
  icon?: ComponentType<{ size?: number }>;
  /** Whether it applies to this entry: a person, a group, an agent. */
  applies?(entry: DirectoryCard): boolean;
  run(entry: DirectoryCard): void;
}

const actions = new Map<string, PersonAction>();
/** Called by an app's manifest: puts its action on every card it applies to. */
export function registerPersonAction(action: PersonAction) { actions.set(action.id, action); }
export const personActions = (entry: DirectoryCard) => [...actions.values()].filter((action) => action.applies?.(entry) ?? entry.kind === "person");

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
        {card.reading && <span className="pc-line">{card.reading}</span>}
        {card.kind === "agent" && <span className="pc-line">{t("workspace.people.agentOf", { name: card.ofName ?? "" })}</span>}
        {card.guest && <span className="pc-mark">{t("workspace.people.guest")}</span>}
        {card.email && <span className="pc-line">{card.email}</span>}
      </div>
    </div>
    {card.kind === "group" && <p className="pc-line">{[card.description, t("workspace.people.members", { count: card.memberCount ?? 0 })].filter(Boolean).join(" · ")}</p>}
    {card.kind === "person" && <ul className="pc-facts">
      {time && <li>{t("workspace.people.localTime", { time })}</li>}
      <li className="pc-unavailable" title={t("workspace.people.availabilityReason")}><CalendarDays size={16}/>{t("workspace.people.availabilityUnavailable")}</li>
      {card.groups && card.groups.length > 0 && <li>{t("workspace.people.inGroups", { groups: card.groups.map((group) => group.name).join(", ") })}</li>}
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

const OPEN_AFTER = 400;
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
  useEffect(() => {
    let live = true;
    void readCard(id).then((found) => { if (live) setCard(found ?? null); });
    return () => { live = false; clearTimeout(timer.current); };
  }, [id]);
  const later = (next: boolean, wait: number) => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(next), wait); };
  const name = card?.name ?? entry?.name ?? (card === null ? t("workspace.people.unknown") : "…");
  return <span className={`pc-holder ${className}`} onMouseEnter={() => later(true, OPEN_AFTER)} onMouseLeave={() => later(false, CLOSE_AFTER)}>
    <span className="pc-trigger" tabIndex={0} aria-haspopup="dialog" aria-expanded={open && Boolean(card)} aria-controls={open && card ? popup : undefined}
      onFocus={() => later(true, 0)} onBlur={() => later(false, CLOSE_AFTER)} onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
      {children ?? name}
    </span>
    {/* Tabbing from the name into the card's actions keeps it open; leaving both closes it. */}
    {open && card && <span id={popup} role="dialog" aria-label={card.name} className="pc-popup" onMouseEnter={() => clearTimeout(timer.current)} onMouseLeave={() => later(false, CLOSE_AFTER)}
      onFocus={() => clearTimeout(timer.current)} onBlur={() => later(false, CLOSE_AFTER)} onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
      <PersonCard card={card}/>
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
