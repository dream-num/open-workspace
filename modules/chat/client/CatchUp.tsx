import type { CatchUp, ConversationView } from "@open-workspace/chat-contracts";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Lock, X } from "@open-workspace/client-core/ui/icons";
import type { Availability } from "@open-workspace/core/capability";
import { useEffect, useState } from "react";
import { chatApi } from "./api";
import { conversationHref, useHomePane } from "./home-pane";
import { SUMMARY_CHOICE_MS } from "./arrivals";

/*
 * A reader's catch-up on their unread messages (CA5; AGH-240, HAT-88), offered at the unread line of a space whose agent
 * makes summaries, as Google Chat offers "Summarize" above what one has not read. The summary is the reader's alone:
 * it is drawn here and posted nowhere, says so, and each point links to the messages it rests on. Where the AI feature
 * is off, the offer is shown disabled with the reason the server gives.
 */

export function CatchUpOffer({ conversation, readingSummary }: { conversation: ConversationView; readingSummary?: (active: boolean) => void }) {
  const t = useT();
  const inHome = useHomePane();
  const locale = useLocale();
  const [availability, setAvailability] = useState<Availability | null>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CatchUp>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    setAvailability(undefined);
    void chatApi.catchUpAvailability().then((found) => { if (live) setAvailability(found ?? null); }, () => { if (live) setAvailability(null); });
    return () => { live = false; };
  }, [conversation.id, locale]);
  const ready = availability?.state === "ready";
  const reason = availability && availability.state !== "ready" ? availability.reason ?? t("chat.catchUp.unavailable") : availability === null ? t("chat.catchUp.unavailable") : undefined;

  // A focused page can otherwise mark the input read before the reader can
  // choose a summary. Leave room for the busy timeline's marker within CHAT-030.
  const offered = ready || availability === undefined;
  useEffect(() => {
    if (!readingSummary || result || error || !offered) return;
    readingSummary(true);
    const timer = busy ? undefined : setTimeout(() => readingSummary(false), SUMMARY_CHOICE_MS);
    return () => {
      clearTimeout(timer);
      readingSummary(false);
    };
  }, [readingSummary, busy, result, error, offered]);

  async function ask() {
    setBusy(true);
    setError(undefined);
    try { setResult(await chatApi.catchUp(conversation.id)); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  return <div className="ch-catchup">
    {!result && <div className="ch-catchup-offer">
      <button type="button" className="ch-catchup-button" disabled={!ready || busy} aria-describedby={reason ? `catchup-why-${conversation.id}` : undefined}
        title={reason} onClick={() => void ask()}><AgentEntryMark size={18}/><span>{busy ? t("chat.catchUp.working") : t("chat.catchUp.offer")}</span></button>
      {reason && <small id={`catchup-why-${conversation.id}`} className="ch-catchup-why">{reason}</small>}
    </div>}
    {error && <p className="ch-catchup-error" role="alert">{error}</p>}
    {result && <section className="ch-catchup-card" aria-label={t("chat.catchUp.title")}>
      <header>
        <AgentEntryMark size={18}/>
        <h3>{t("chat.catchUp.title")}</h3>
        <span className="ch-catchup-private"><Lock size={14}/>{t("chat.catchUp.private")}</span>
        <button type="button" className="ch-icon-button" aria-label={t("chat.close")} onClick={() => setResult(undefined)}><X size={20}/></button>
      </header>
      {result.points.length ? <ul>
        {result.points.map((point, index) => <li key={index}>
          <span>{point.text}</span>
          {point.links.map((link, at) => <a key={link.message} className="ch-catchup-link" href={conversationHref({ conversation: conversation.id, thread: link.thread, message: link.message }, inHome)}
            aria-label={t("chat.catchUp.source", { number: at + 1 })}>{at + 1}</a>)}
        </li>)}
      </ul> : <p className="ch-note">{t("chat.catchUp.nothing")}</p>}
      <footer>
        {result.count > 0 && <small>{t("chat.catchUp.from", { count: result.count })}{result.more ? ` ${t("chat.catchUp.more")}` : ""}</small>}
        {result.notices?.map((notice) => <small key={notice} role="note">{notice}</small>)}
      </footer>
    </section>}
  </div>;
}
