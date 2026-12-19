import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import type { ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { Check, X } from "@open-workspace/client-core/ui/icons";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { chatApi } from "./api";

type Watch = (element: HTMLElement) => () => void;
const Receipts = createContext<{ observe?: Watch; counts: ReadonlyMap<string, number>; disabled?: boolean }>({ counts: new Map() });

// Only outgoing bubbles register. Batch visible ids on each timeline and never poll individual reader lists.
export function VisibleReceipts({ conversation, children }: { conversation: ConversationView; children: ReactNode }) {
  const [observe, setObserve] = useState<Watch>();
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [disabled, setDisabled] = useState(false);
  useEffect(() => {
    const direct = conversation.kind === "direct";
    if (conversation.receiptsAvailable === false || (!direct && conversation.kind !== "group" && conversation.kind !== "space")) return;
    const visible = new Set<HTMLElement>();
    let active = true;
    let running = false;
    let dirty = false;
    let timer: number | undefined;
    function schedule(delay: number) {
      window.clearTimeout(timer);
      if (!active || document.hidden || !visible.size) return;
      if (running) { dirty = true; return; }
      timer = window.setTimeout(refresh, delay);
    }
    async function refresh() {
      running = true;
      dirty = false;
      const timelines = new Map<string, Set<string>>();
      for (const element of visible) {
        const thread = element.dataset.thread ?? "";
        const ids = timelines.get(thread) ?? new Set<string>();
        ids.add(element.dataset.receipt!);
        timelines.set(thread, ids);
      }
      const next = new Map<string, number>();
      let off = false;
      try {
        for (const ids of timelines.values()) {
          const messages = [...ids];
          for (let index = 0; index < messages.length; index += 100) {
            if (!active || document.hidden) return;
            const batch = messages.slice(index, index + 100);
            const result = await chatApi.receipts(conversation.id, batch, direct ? {} : { summary: true });
            if (result.disabled) { off = true; break; }
            for (const id of result.seen) next.set(id, 1);
            for (const entry of result.counts ?? []) next.set(entry.message, entry.count);
          }
          if (off) break;
        }
        if (active) {
          setDisabled(off);
          setCounts(previous => {
            if (off) return new Map();
            if (previous.size === next.size && [...next].every(([id, count]) => previous.get(id) === count)) return previous;
            return next;
          });
        }
      } catch {
        if (active) setCounts(new Map());
      } finally {
        running = false;
        schedule(dirty ? 150 : 5000);
      }
    }
    const watch = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        if (!element.isConnected) continue;
        if (entry.isIntersecting) visible.add(element);
        else visible.delete(element);
      }
      schedule(150);
    });
    setObserve(() => (element: HTMLElement) => {
      watch.observe(element);
      return () => {
        watch.unobserve(element);
        visible.delete(element);
      };
    });
    const resume = () => schedule(0);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      active = false;
      watch.disconnect();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      setObserve(undefined);
      setCounts(new Map());
      setDisabled(false);
    };
  }, [conversation.id, conversation.kind, conversation.receiptsAvailable]);
  return <Receipts.Provider value={{ observe, counts, disabled }}>{children}</Receipts.Provider>;
}

export function MessageReceipt({ message, direct, open }: { message: ChatMessage; direct: boolean; open(): void }) {
  const t = useT();
  const { observe, counts, disabled } = useContext(Receipts);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const target = ref.current;
    if (target && observe) return observe(target);
  }, [observe, message.id, message.thread]);
  const count = counts.get(message.id);
  const label = direct ? t(count ? "chat.receipts.read" : "chat.receipts.pending")
    : count === undefined ? t("chat.receipts.show") : t("chat.receipts.count", { count });
  return <span className="ch-receipt" ref={ref} data-receipt={message.id} data-thread={message.thread} data-read={Boolean(count)}>
    {!disabled && (direct
      ? <span className="ch-receipt-ring" role="img" aria-label={label} title={label}>{!!count && <Check size={14}/>}</span>
      : <Button size="sm" aria-label={label} title={label} aria-haspopup="dialog" onClick={open}>
        <span className="ch-receipt-ring">{count ?? "…"}</span>
      </Button>)}
  </span>;
}

export function Readers({ conversation, message, close }: { conversation: string; message: string; close(): void }) {
  const t = useT();
  const [page, setPage] = useState<Awaited<ReturnType<typeof chatApi.receipts>>>();
  const [cursors, setCursors] = useState<string[]>([]);
  const after = cursors.at(-1);
  const { disabled } = useContext(Receipts);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let active = true;
    setPage(undefined);
    if (disabled) return;
    setBusy(true);
    setError("");
    void chatApi.receipts(conversation, [message], { after }).then(result => {
      if (!active) return;
      setPage(result);
    }).catch(failure => {
      if (active) { setPage(undefined); setError(errorText(failure)); }
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [conversation, message, after, disabled]);
  return <Modal className="ch-readers" labelledBy="ch-readers-title" onClose={close}>
    <header className="ch-settings-head">
      <h2 id="ch-readers-title">{t("chat.receipts.show")}</h2>
      <IconButton className="ch-icon-button" icon={X} label={t("chat.close")} onClick={close}/>
    </header>
    {disabled || page?.disabled ? <p>{t("chat.receipts.forcedOff")}</p> : <>
      {page && (page.readers.length
        ? <ul>{page.readers.map(reader => <li key={reader.id}>
          <PersonName fitViewport id={reader.id} entry={reader} fallbackCard={{ kind: "person", ...reader }} className="ch-reader">
            <span aria-hidden><Avatar user={reader} size={32} className="ch-avatar"/></span>
            <span className="ch-reader-name">{reader.name}</span>
          </PersonName>
        </li>)}</ul>
        : <p>{t("chat.receipts.empty")}</p>)}
      {error && <p className="ch-error" role="alert">{error}</p>}
      {busy ? <LoadingBar label={t("chat.loading")}/> : (after || page?.next) && <footer>
        {after && <Button size="sm" className="ch-readers-more" onClick={() => setCursors(cursors.slice(0, -1))}>{t("chat.receipts.previous")}</Button>}
        {page?.next && <Button size="sm" className="ch-readers-more" onClick={() => setCursors([...cursors, page.next!])}>{t("chat.receipts.more")}</Button>}
      </footer>}
    </>}
  </Modal>;
}
