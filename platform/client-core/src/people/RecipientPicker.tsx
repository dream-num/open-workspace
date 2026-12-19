import { inspectPerson, PersonChip } from "./PersonCard";
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { LoadingBar } from "../ui/LoadingBar";
import { useSession } from "../account";
import {
  RECIPIENT_SEARCH_LIMIT, recipientCapabilities, recipientSection, recipientSections, type Recipient, type RecipientKind, type RecipientPurpose,
  type RecipientSearchInput, type RecipientSearchResult, type RecipientSection,
} from "@open-workspace/core/recipient";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { Globe, Users, X } from "../ui/icons";
import { useComponent } from "../ui/useComponent";
import { conversationAvatar, type ConversationAvatarComponent } from "./actions";
import { loadSkinPart } from "../interface";

void loadSkinPart("people");

/*
 * One recipient picker (BRG-011; decision 0071), shared by Chat's Forward, a conversation's automatic forwarding and
 * Flows' "Send message": Me first, then people and conversations of the workspace, then outside conversations and
 * outside people where the organization's connections offer them. What is offered is the server's to decide
 * (chat.recipient.search): only what the caller may send to, a guest only what a guest may reach. A recipient that is
 * shown and may not be chosen, as an outside one for an encrypted conversation's message (BRG-014), is drawn disabled
 * with its reason.
 *
 * It is a combobox with a listbox, used from the keyboard as the people picker is (arrows, Enter or Tab to pick,
 * Escape to close), and drawn on the people picker's measures, which follow Google Chat's mention picker
 * (docs/ui/chat.md, "Mention picker" and "The conversation with oneself and the recipient picker").
 */

const WAIT = 120;

/** The page's call of the search: the capability's id is the core's, so no module is named here. */
export const searchRecipients = (input: RecipientSearchInput) => callCapability<RecipientSearchResult>(recipientCapabilities.search.id, input);

/** A recipient's key, unique across kinds: what `exclude` and the chosen list hold. */
export const recipientKey = (recipient: Pick<Recipient, "kind" | "id">) => `${recipient.kind}:${recipient.id ?? ""}`;

const HEADINGS: Record<RecipientSection, string> = {
  me: "workspace.recipients.me", inside: "workspace.recipients.inside",
  outsideConversations: "workspace.recipients.outsideConversations", outsidePeople: "workspace.recipients.outsidePeople",
};

export interface RecipientQuery {
  /** What the place accepts; every kind when absent. */
  kinds?: RecipientKind[];
  /** What the recipient is picked for: a forward when absent; a rule and a shared flow are never offered Me. */
  purpose?: RecipientPurpose;
  /** For a flow: whether it is shared in the organization. */
  shared?: boolean;
  /** The conversation the message comes from. */
  from?: string;
  /** For a forward: the message forwarded. */
  message?: string;
  /** Keys (recipientKey) not to offer: those already chosen. */
  exclude?: string[];
}

/** The server's answer to what is typed, a moment after the typing stops; `undefined` while the list is closed. */
export function useRecipientSearch(query: string | undefined, { kinds, purpose, shared, from, message, exclude }: RecipientQuery, search = searchRecipients) {
  const t = useT();
  const [state, setState] = useState<{ results: Recipient[]; more: boolean; loading: boolean; failed: boolean }>({ results: [], more: false, loading: false, failed: false });
  // What this reader calls Me finds it, as "me" does.
  const meName = t("workspace.recipients.me");
  const key = JSON.stringify([query, kinds, purpose, shared, from, message, exclude, meName]);
  useEffect(() => {
    if (query === undefined) { setState({ results: [], more: false, loading: false, failed: false }); return; }
    let live = true;
    setState((previous) => ({ ...previous, loading: true }));
    const timer = setTimeout(() => {
      const skip = new Set(exclude ?? []);
      search({
        query, meName, ...(kinds ? { kinds } : {}), ...(purpose ? { purpose } : {}), ...(shared ? { shared } : {}), ...(from ? { from } : {}), ...(message ? { message } : {}),
        limit: Math.min(RECIPIENT_SEARCH_LIMIT, 20 + skip.size),
      })
        .then(({ results, more }) => { if (live) setState({ results: results.filter((entry) => !skip.has(recipientKey(entry))).slice(0, 20), more, loading: false, failed: false }); })
        .catch(() => { if (live) setState({ results: [], more: false, loading: false, failed: true }); });
    }, WAIT);
    return () => { live = false; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

/** How a recipient is named and described in the reader's language. */
export function useRecipientText() {
  const t = useT();
  return {
    name(recipient: Recipient) {
      if (recipient.kind !== "me") return recipient.name;
      return recipient.target ? t("workspace.recipients.meOn", { platform: recipient.target.display.platform }) : t("workspace.recipients.me");
    },
    detail(recipient: Recipient) {
      // A reason this page knows is said in the reader's language; another is the server's English.
      if (recipient.unavailable) return recipient.unavailable.why === "encrypted" ? t("workspace.recipients.encrypted") : recipient.unavailable.reason;
      switch (recipient.kind) {
        case "me": return recipient.target ? recipient.detail ?? "" : t("workspace.recipients.meDetail", { name: recipient.name });
        case "member": return [recipient.detail, recipient.external ? t("workspace.people.guest") : ""].filter(Boolean).join(" · ");
        case "conversation": return recipient.conversationKind === "space" ? t("workspace.recipients.space", { count: recipient.memberCount ?? 0 })
          : t("workspace.recipients.group", { count: recipient.memberCount ?? 0 });
        case "target": return t("workspace.recipients.outsideOn", { platform: recipient.target?.display.platform ?? recipient.detail ?? "" });
        case "outsidePerson": return [recipient.account, recipient.target?.display.platform].filter(Boolean).join(" · ");
      }
    },
  };
}

function useConversationAvatar(entries: Recipient[]) {
  return useComponent(entries.some(entry => entry.kind === "conversation") ? conversationAvatar() : undefined);
}

function RecipientAvatar({ recipient, name, size = 32, ConversationAvatar }: {
  recipient: Recipient; name: string; size?: number; ConversationAvatar?: ConversationAvatarComponent | null;
}) {
  const self = useSession()?.principal?.user;
  if (recipient.kind === "conversation") {
    if (ConversationAvatar && recipient.id) return <ConversationAvatar size={size} conversation={{
      id: recipient.id, name, kind: recipient.conversationKind, avatarUrl: recipient.picture, avatarPeople: recipient.avatarPeople,
    }}/>;
    return recipient.conversationKind === "space"
      ? <span className="pp-avatar rp-space" aria-hidden="true">{[...(name.trim() || "?")][0].toLocaleUpperCase()}</span>
      : <span className="pp-avatar group" aria-hidden="true"><Users size={20}/></span>;
  }
  if (recipient.kind === "target") return <span className="pp-avatar group" aria-hidden="true"><Globe size={20}/></span>;
  const person = recipient.kind === "me" ? self : recipient;
  const id = recipient.kind === "me" ? self?.id : recipient.kind === "member" ? recipient.id : undefined;
  return <PersonChip id={id} name={name} picture={person?.picture} size={size} avatarOnly defer/>;
}

/** The list, a listbox in the picker's sections whose active option the field names. Disabled options are not in `order`. */
export function RecipientList({ id, label, results, active, loading, failed, more, onPick, onActive }: {
  id: string; label: string; results: Recipient[]; active: number; loading?: boolean; failed?: boolean; more?: boolean;
  onPick: (recipient: Recipient) => void; onActive: (index: number) => void;
}) {
  const t = useT();
  const text = useRecipientText();
  const ConversationAvatar = useConversationAvatar(results);
  const rows: ReactNode[] = [];
  let index = 0;
  for (const section of recipientSections) {
    const part = results.filter((entry) => recipientSection(entry) === section);
    if (!part.length) continue;
    rows.push(<li key={`h-${section}`} role="presentation" className="pp-heading" id={`${id}-h-${section}`}>{t(HEADINGS[section])}</li>);
    for (const entry of part) {
      const at = index++;
      const name = text.name(entry);
      const detail = text.detail(entry);
      const disabled = Boolean(entry.unavailable);
      rows.push(<li key={recipientKey(entry)} id={`${id}-${at}`} role="option" aria-selected={at === active} aria-disabled={disabled || undefined}
        aria-describedby={`${id}-h-${section}`} className={`pp-option ${disabled ? "rp-disabled" : ""}`} title={disabled ? entry.unavailable!.reason : undefined}
        onMouseDown={(event) => { event.preventDefault(); if (!disabled) onPick(entry); }} onMouseMove={() => { if (at !== active) onActive(at); }}>
        <RecipientAvatar recipient={entry} name={name} ConversationAvatar={ConversationAvatar}/>
        <span className="pp-who"><span className="pp-name">{name}</span>{detail && <span className="pp-detail">{detail}</span>}</span>
      </li>);
    }
  }
  return <ul id={id} role="listbox" aria-label={label} className="pp-list">
    {rows}
    {!results.length && <li role="presentation" className="pp-end">{loading ? <LoadingBar label={t("workspace.people.searching")}/> : failed ? t("workspace.recipients.failed") : t("workspace.recipients.none")}</li>}
    {results.length > 0 && !loading && <li role="presentation" className="pp-end">{more ? t("workspace.people.typeMore") : t("workspace.people.noMore")}</li>}
  </ul>;
}

/** The results in the order the list shows them, by section. */
const ordered = (results: Recipient[]) => recipientSections.flatMap((section) => results.filter((entry) => recipientSection(entry) === section));

/**
 * A field that picks recipients. Focused while empty it offers Me and the caller's recent conversations; typing
 * narrows from the first character. `chosen` is drawn as chips before the text, each with its way to take it back;
 * a single pick (Chat's "Find a chat") passes none.
 */
export function RecipientPicker({ label, placeholder, onPick, chosen = [], onRemove, kinds, purpose, shared, from, message, exclude, disabled, autoFocus, search }: RecipientQuery & {
  label: string; placeholder?: string; onPick: (recipient: Recipient) => void; chosen?: Recipient[]; onRemove?: (recipient: Recipient) => void;
  disabled?: boolean; autoFocus?: boolean; search?: (input: RecipientSearchInput) => Promise<RecipientSearchResult>;
}) {
  const t = useT();
  const id = useId();
  const text = useRecipientText();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const found = useRecipientSearch(open ? query : undefined, { kinds, purpose, shared, from, message, exclude: [...exclude ?? [], ...chosen.map(recipientKey)] }, search);
  const results = ordered(found.results);
  const ConversationAvatar = useConversationAvatar(chosen);
  useEffect(() => setActive(Math.max(0, results.findIndex((entry) => !entry.unavailable))), [found.results]);
  const pick = (recipient: Recipient) => { if (recipient.unavailable) return; onPick(recipient); setQuery(""); setOpen(false); };
  function keys(event: KeyboardEvent) {
    if (!open && event.key === "ArrowDown") { setOpen(true); return; }
    if (event.key === "Backspace" && !query && chosen.length && onRemove) { onRemove(chosen[chosen.length - 1]); return; }
    if (!open || inspectPerson(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!results.length) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : results.length - 1;
      let next = active;
      for (let tries = 0; tries < results.length; tries++) {
        next = (next + step) % results.length;
        if (!results[next].unavailable) break;
      }
      setActive(next);
      return;
    }
    if ((event.key === "Enter" || event.key === "Tab") && results[active] && !event.nativeEvent.isComposing) {
      if (event.key === "Enter" || !results[active].unavailable) event.preventDefault();
      pick(results[active]);
      return;
    }
    if (event.key === "Escape") { event.preventDefault(); setOpen(false); }
  }
  return <div className="pp-field rp-field" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <div className="rp-box">
      {chosen.map((recipient) => <span key={recipientKey(recipient)} className="rp-chip">
        <RecipientAvatar recipient={recipient} name={text.name(recipient)} size={24} ConversationAvatar={ConversationAvatar}/>
        <span title={text.name(recipient)}>{text.name(recipient)}</span>
        {onRemove && <button type="button" aria-label={t("workspace.recipients.remove", { name: text.name(recipient) })} onClick={() => onRemove(recipient)}><X size={16}/></button>}
      </span>)}
      <input type="text" role="combobox" aria-label={label} placeholder={chosen.length ? undefined : placeholder} value={query} disabled={disabled} autoComplete="off" autoFocus={autoFocus}
        aria-expanded={open} aria-controls={`${id}-list`} aria-autocomplete="list" aria-activedescendant={open && results[active] ? `${id}-list-${active}` : undefined}
        onChange={(event) => { setQuery(event.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={keys}/>
    </div>
    {open && <div className="pp-popup"><RecipientList id={`${id}-list`} label={label} results={results} active={active} loading={found.loading} failed={found.failed} more={found.more}
      onPick={pick} onActive={setActive}/></div>}
  </div>;
}
