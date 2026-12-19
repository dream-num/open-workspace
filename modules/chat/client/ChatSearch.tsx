import { useEffect, useId, useRef, useState } from "react";
import type { ConversationView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { RecipientList, useRecipientSearch } from "@open-workspace/client-core/people/RecipientPicker";
import { errorText } from "@open-workspace/client-core/shell";
import { composing } from "@open-workspace/client-core/text";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Search, X } from "@open-workspace/client-core/ui/icons";
import type { Recipient } from "@open-workspace/core/recipient";
import { openRecipient } from "./api";
import { nameOf } from "./Conversation";

// Opening an existing direct chat doesn't change its last message time. Keep it above newer spaces.
function recentChats(views: ConversationView[], current: string | undefined, me: string, t: ReturnType<typeof useT>) {
  const here = views.find(view => view.id === current);
  const recent = here ? [here, ...views.filter(view => view !== here)] : views;
  const rows: Recipient[] = [];
  for (const view of recent) {
    if (view.kind === "self" || view.kind === "ephemeral") continue;
    if (view.kind === "direct") {
      const person = view.people.find(entry => entry.id !== me);
      if (person) rows.push({ kind: "member", id: person.id, name: person.name, detail: person.email, picture: person.picture, external: person.external });
    } else {
      rows.push({ kind: "conversation", id: view.id, name: nameOf(view, me, t), conversationKind: view.kind,
        memberCount: view.memberCount, picture: view.avatarUrl, avatarPeople: view.avatarPeople ?? view.people });
    }
    if (rows.length === 5) break;
  }
  return rows;
}

export function ChatSearch({ initial, conversations, current, scope, me, onFound, onSearch }: {
  initial: string; conversations?: ConversationView[]; current?: string; me: string; onFound(id: string): void; scope?: string; onSearch(query: string, scope?: string): void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [global, setGlobal] = useState(false);
  const room = global ? undefined : conversations?.find(view => view.id === scope && view.kind !== "ephemeral");
  const name = room ? nameOf(room, me, t) : undefined;
  const list = useId();
  const [value, setValue] = useState(initial);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = value.trim();
  const { results, loading, failed } = useRecipientSearch(open && query ? query : undefined, { kinds: ["me", "member", "conversation"] });
  const options = !open ? [] : !query ? recentChats(conversations ?? [], current, me, t)
    : loading || failed ? [] : results.filter(entry => !entry.unavailable && !entry.target).slice(0, 5);
  const expanded = open && Boolean(options.length || query || error);
  const selected = expanded && options[active] ? `${list}-${active}` : undefined;
  useEffect(() => {
    if (selected) document.getElementById(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function edit(text: string) {
    setValue(text); setActive(-1); setError(""); setOpen(true);
  }
  function close() {
    setActive(-1); setOpen(false); setError("");
  }
  async function pick(entry: Recipient) {
    if (busy) return;
    setBusy(true);
    try {
      const id = await openRecipient(entry);
      if (id) { close(); setValue(""); input.current?.blur(); onFound(id); }
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  function search() {
    close(); input.current?.blur();
    onSearch(query, room?.id);
  }

  return <div className="ch-search-wrap" data-open={expanded} aria-busy={busy}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <form className="ch-search-box" role="search" onSubmit={event => { event.preventDefault(); if (!busy) search(); }}>
      <button type="submit" aria-label={t("chat.search")} title={t("chat.search")}><Search size={24}/></button>
      {name && <button className="ch-scope" type="button" aria-label={t("chat.scope.remove")} title={t("chat.scope.remove")}
        onClick={() => { setGlobal(true); input.current?.focus(); }}><span>{name}</span><X size={16}/></button>}
      <input ref={input} type="search" autoComplete="off" aria-label={t("chat.searchInChat")} placeholder={name ? t("chat.scope.hint", { name }) : t("chat.searchInChat")}
        value={value} readOnly={busy} aria-autocomplete="list" aria-controls={expanded && options.length ? list : undefined}
        aria-activedescendant={selected} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
        onChange={event => edit(event.target.value)} onKeyDown={event => {
          if (composing(event) || busy) { if (event.key === "Enter") event.preventDefault(); return; }
          if (event.key === "Escape" && open) { event.preventDefault(); close(); }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault(); setOpen(true);
            if (options.length) setActive(event.key === "ArrowDown" ? (active + 1) % options.length : active <= 0 ? options.length - 1 : active - 1);
          }
          if (event.key === "Enter" && selected) { event.preventDefault(); void pick(options[active]); }
        }}/>
      {value && <IconButton icon={X} label={t("chat.clearSearch")} onClick={() => { edit(""); input.current?.focus(); }}/>}
    </form>
    {expanded && <div className="ch-search-suggestions">
      {loading && <LoadingBar label={t("chat.loading")}/>}
      {options.length > 0 && <RecipientList id={list} label={t("chat.find.open")} results={options} active={active}
        onActive={setActive} onPick={entry => void pick(entry)}/>}
      {error && <p role="alert" className="ch-error">{error}</p>}
      {failed && <p role="status">{t("workspace.recipients.failed")}</p>}
      {query && <button type="button" disabled={busy} onClick={search} onMouseDown={event => event.preventDefault()}>
        <Search size={18}/>{t(name ? "chat.searchConversation" : "chat.searchAll")}</button>}
    </div>}
  </div>;
}
