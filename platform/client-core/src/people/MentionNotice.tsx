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

export function MentionNotice({ app, resource, onUndone }: NoticeScope & {
  /** Called with the mentions an Undo took back, for an app that also takes the name out of what it shows. */
  onUndone?(mentions: PendingMention[]): void;
}) {
  const t = useT();
  const signedIn = Boolean(useSession()?.principal);
  const [held, setHeld] = useState<PendingMention[]>([]);
  /** The server's clock less the page's, from the last answer. */
  const [ahead, setAhead] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [afterword, setAfterword] = useState<"workspace.mention.undone" | "workspace.mention.tooLate">();
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    if (!signedIn) return;
    try {
      const answer = await callCapability<PendingMentions>(mentionHoldCapabilities.pending);
      if (!live.current) return;
      setAhead(answer.at - Date.now());
      setHeld(answer.mentions);
      setNow(Date.now());
    } catch { /* Without the notifications module there is nothing held and nothing to show. */ }
  }, [signedIn]);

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
  useLiveEvents(signedIn ? Object.values(mentionHoldEventTypes) : [], (event) => {
    const id = (event.data as { mention?: string }).mention;
    if (event.type === mentionHoldEventTypes.held) void load();
    else if (id) setHeld((current) => current.filter((mention) => mention.id !== id));
  }, () => void load());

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
    setAfterword(undone.length === asked.length ? "workspace.mention.undone" : "workspace.mention.tooLate");
    if (undone.length) onUndone?.(undone);
  }

  if (!notice && !afterword) return null;
  const text = notice ? noticeText(notice) : undefined;
  // Read out once per set of people, not once a second: the seconds that tick are for the eye.
  const spoken = notice ? t(text!.id, { ...text!.params, seconds: Math.max(1, Math.ceil((notice.mentions[0].dueAt - notice.mentions[0].createdAt) / 1000)) }) : t(afterword!);
  return <div className="mention-notice" data-testid="mention-notice">
    <span className="sr-only" role="status" aria-live="polite">{spoken}</span>
    <span className="mention-notice-text" aria-hidden="true">{notice ? t(text!.id, text!.params) : t(afterword!)}</span>
    {notice && <button type="button" className="mention-notice-undo" disabled={busy} onClick={() => void undo()}>{t("workspace.mention.undo")}</button>}
  </div>;
}
