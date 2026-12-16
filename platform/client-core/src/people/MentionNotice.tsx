import { useCallback, useEffect, useRef, useState } from "react";
import { mentionHoldCapabilities, mentionHoldEventTypes, type PendingMention, type PendingMentions } from "@open-workspace/core/mention";
import { useSession } from "../account";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { loadSkinPart } from "../interface";
import { useLiveEvents } from "../live";
import { noticeAt, noticeText, onMentionMade, type NoticeScope } from "./mention-notice";

void loadSkinPart("people");

export { mentionMade, type NoticeScope } from "./mention-notice";

/*
 * The notice an app shows after a mention (MN1, decision 0094, point 2): "Lina will be notified in 10 seconds", with
 * Undo. One component for every app, as the picker and the card are (decision 0030): an app renders it in its page
 * and calls `mentionMade()` when it sent or saved something with a mention.
 *
 * The delay is the server's, never the page's. The notice shows what the server holds for the person (the two
 * capabilities of `mentionHoldCapabilities`: the list, and Undo), counting down to the server's own time. Closing the page neither
 * loses nor hastens a mention, and a page opened again within the delay shows the notice again. The three events
 * about the author's inbox keep it current over the live channel.
 *
 * Google has no delayed mention: this is a deliberate difference, drawn as the workspace's own snackbar
 * (docs/ui/README.md, "People").
 */

/** How long after a mention was made the server is asked again: its event passes through the outbox first. */
const ASK_AFTER_MS = [300, 1000, 2500];
/** How long the word after an Undo, or after one that came too late, stays. */
const AFTERWORD_MS = 4000;

/** Undo from the keyboard, wherever the focus is, while the notice shows: the delay is short and the button far. */
const UNDO_KEYS = "Alt+Shift+Z";

export function MentionNotice({ app, resource, onUndone, delivered, above }: NoticeScope & {
  /** Called with the mentions an Undo took back, for an app that also takes the name out of what it shows. */
  onUndone?(mentions: PendingMention[]): void;
  /**
   * The app delivered what the mention is written in at once and holds only the mention's own alert, as Chat does
   * with a message: after an Undo the notice then says so, instead of saying that nobody was notified.
   */
  delivered?: boolean;
  /** Pixels from the bottom of the window, where the app keeps something of its own there, as Chat its composer. */
  above?: number;
}) {
  const t = useT();
  const principal = useSession()?.principal;
  const [held, setHeld] = useState<PendingMention[]>([]);
  /** The server's clock less the page's, from the last answer. */
  const [ahead, setAhead] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [afterword, setAfterword] = useState<{ id: "workspace.mention.undone" | "workspace.mention.undoneDelivered" | "workspace.mention.tooLate"; params?: Record<string, string | number> }>();
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    if (!principal) return;
    try {
      const answer = await callCapability<PendingMentions>(mentionHoldCapabilities.pending);
      if (!live.current) return;
      setAhead(answer.at - Date.now());
      setHeld(answer.mentions);
      setNow(Date.now());
    } catch { /* Without the notifications module there is nothing held and nothing to show. */ }
  }, [principal]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timers = new Set<number>();
    const stop = onMentionMade(() => {
      for (const ms of ASK_AFTER_MS) {
        const timer = window.setTimeout(() => { timers.delete(timer); void load(); }, ms);
        timers.add(timer);
      }
    });
    return () => { stop(); timers.forEach((timer) => window.clearTimeout(timer)); };
  }, [load]);
  useLiveEvents(principal ? Object.values(mentionHoldEventTypes) : [], (event) => {
    const id = (event.data as { mention?: string }).mention;
    if (event.type === mentionHoldEventTypes.held) void load();
    else if (id) setHeld((current) => current.filter((mention) => mention.id !== id));
  }, reason => {
    // Joining an already open channel coincides with the initial load above. Reconnects still need a fresh read.
    if (reason !== "subscribed") void load();
  });

  const notice = noticeAt(held, now + ahead, { ...(app ? { app } : {}), ...(resource ? { resource } : {}) });
  const waiting = Boolean(notice);
  // The seconds shown follow the clock only while something waits.
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [waiting]);
  useEffect(() => {
    if (!afterword) return;
    const timer = window.setTimeout(() => setAfterword(undefined), AFTERWORD_MS);
    return () => window.clearTimeout(timer);
  }, [afterword]);

  async function undo() {
    if (!notice || busy) return;
    setBusy(true);
    const asked = notice.mentions;
    const answers = await Promise.allSettled(asked.map((mention) => callCapability(mentionHoldCapabilities.undo, { mention: mention.id })));
    if (!live.current) return;
    const undone = asked.filter((_mention, index) => answers[index].status === "fulfilled");
    setHeld((current) => current.filter((mention) => !asked.some((one) => one.id === mention.id)));
    setBusy(false);
    // One the server had begun to tell, or had told, can no longer be taken back: say so instead of pretending.
    const people = new Map(undone.map((mention) => [mention.person.id, mention.person.name]));
    setAfterword(undone.length !== asked.length ? { id: "workspace.mention.tooLate" }
      : delivered ? { id: "workspace.mention.undoneDelivered", params: { count: people.size, name: [...people.values()][0] ?? "" } } : { id: "workspace.mention.undone" });
    if (undone.length) onUndone?.(undone);
  }
  const undoNow = useRef(undo);
  undoNow.current = undo;
  useEffect(() => {
    if (!waiting) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.code !== "KeyZ") return;
      event.preventDefault();
      void undoNow.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [waiting]);
  // What is read out names the people and the seconds left when they were first shown; it changes with the people, not with the clock.
  const said = useRef<{ key: string; text: string }>({ key: "", text: "" });

  const text = notice ? noticeText(notice) : undefined;
  const spokenKey = notice ? notice.mentions.map((mention) => mention.id).join(" ") : afterword ? afterword.id : "";
  if (said.current.key !== spokenKey) said.current = { key: spokenKey, text: notice ? `${t(text!.id, text!.params)}. ${t("workspace.mention.undoKeys", { keys: UNDO_KEYS })}` : afterword ? t(afterword.id, afterword.params) : "" };
  // The live region stays in the page and only its text changes: a region made together with its text is often not read out.
  return <>
    <span className="sr-only" role="status" aria-live="polite" data-testid="mention-notice-status">{said.current.text}</span>
    {(notice || afterword) && <div className="mention-notice" data-testid="mention-notice" style={above !== undefined ? { bottom: above } : undefined}>
      <span className="mention-notice-text" aria-hidden="true">{notice ? t(text!.id, text!.params) : t(afterword!.id, afterword!.params)}</span>
      {notice && <button type="button" className="mention-notice-undo" disabled={busy} aria-keyshortcuts={UNDO_KEYS} title={t("workspace.mention.undoKeys", { keys: UNDO_KEYS })} onClick={() => void undo()}>{t("workspace.mention.undo")}</button>}
    </div>}
  </>;
}
