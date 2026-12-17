import { digestDeliveries, type ConversationView, type DigestView } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Select } from "@open-workspace/client-core/ui/Select";
import { Lock, MessageCircleReply } from "@open-workspace/client-core/ui/icons";
import type { Availability } from "@open-workspace/core/capability";
import { useEffect, useState } from "react";
import { chatApi } from "./api";
import { conversationHref, useHomePane } from "./home-pane";

/*
 * A space agent's digest in "About this agent" (CA5; AGH-241, HAT-89). The managers set it daily or weekly, posted in
 * the space or in private; posted needs managed mode, and the section says where it goes now. Every member may ask for
 * their own in private and reads it here, with each item linked to its thread; nobody else sees it. Where the AI
 * feature is off, a manager's choices are shown disabled with the server's reason.
 */

export function DigestSection({ conversation, manages, onClose }: { conversation: ConversationView; manages: boolean; onClose(): void }) {
  const t = useT();
  const inHome = useHomePane();
  const locale = useLocale();
  const [view, setView] = useState<DigestView>();
  const [usable, setUsable] = useState<Availability | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    void chatApi.digest(conversation.id).then((found) => { if (live) setView(found); }, (failure) => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [conversation.id, manages, conversation.agent?.mode]);
  useEffect(() => {
    let live = true;
    setUsable(undefined);
    if (manages) void chatApi.digestAvailability().then((found) => { if (live) setUsable(found ?? null); }, () => { if (live) setUsable(null); });
    return () => { live = false; };
  }, [conversation.id, manages, locale]);

  async function act(change: () => Promise<DigestView>, optimistic?: Partial<DigestView>) {
    const previous = view;
    if (optimistic && previous) setView({ ...previous, ...optimistic });
    setBusy(true);
    setError(undefined);
    try { setView(await change()); }
    catch (failure) {
      if (optimistic && previous) setView(previous);
      setError(errorText(failure));
    }
    finally { setBusy(false); }
  }

  const why = usable && usable.state !== "ready" ? usable.reason ?? t("chat.digest.unavailable") : usable === null ? t("chat.digest.unavailable") : undefined;
  const frequency = view?.frequency ?? "off";
  const [latest] = view?.mine ?? [];
  return <section className="ch-agent-digest" aria-label={t("chat.digest.title")}>
    <h3>{t("chat.digest.title")}</h3>
    <p className="ch-note">{t("chat.digest.means")}</p>
    {manages ? <>
      <label className="ch-label">{t("chat.digest.frequency")}
        <Select value={frequency} disabled={busy || usable?.state !== "ready" || !view} aria-describedby={why ? `digest-why-${conversation.id}` : undefined}
          onChange={(event) => void act(() => chatApi.setDigest(conversation.id, { frequency: event.target.value as "daily" | "weekly" | "off", ...(view?.delivery ? { delivery: view.delivery } : {}) }))}>
          <option value="off">{t("chat.digest.off")}</option>
          <option value="daily">{t("chat.digest.daily")}</option>
          <option value="weekly">{t("chat.digest.weekly")}</option>
        </Select></label>
      {why && <small id={`digest-why-${conversation.id}`} className="ch-catchup-why">{why}</small>}
      {view?.frequency && <fieldset className="ch-agent-choice"><legend>{t("chat.digest.delivery")}</legend>
        {digestDeliveries.map((delivery) => <label key={delivery} className="ch-check"><input type="radio" name={`ch-digest-${conversation.id}`} checked={view.delivery === delivery}
          disabled={busy || usable?.state !== "ready"} onChange={() => void act(() => chatApi.setDigest(conversation.id, { frequency: view.frequency!, delivery }), { delivery })}/>
          <span>{t(`chat.digest.${delivery}`)}</span></label>)}
      </fieldset>}
    </> : <p>{view?.frequency ? t(`chat.digest.is.${view.frequency}`) : t("chat.digest.none")}</p>}
    {view?.frequency && <p className="ch-note" role="note">{t(`chat.digest.goes.${view.goes}`, { time: view.at ?? "", zone: view.timeZone ?? "" })}</p>}
    {view?.frequency && <label className="ch-check"><input type="checkbox" checked={view.subscribed} disabled={busy}
      onChange={(event) => { const subscribed = event.target.checked; void act(() => chatApi.subscribeDigest(conversation.id, subscribed), { subscribed }); }}/>
      <span><strong>{t("chat.digest.subscribe")}</strong><small>{t("chat.digest.subscribeMeans")}</small></span></label>}
    {latest && <div className="ch-catchup-card" role="group" aria-label={t("chat.digest.mine", { period: latest.period })}>
      <header><h3>{t("chat.digest.mine", { period: latest.period })}</h3><span className="ch-catchup-private"><Lock size={14}/>{t("chat.catchUp.private")}</span></header>
      <ul>{latest.items.map((item, index) => <li key={index}><span className="ch-digest-kind">{t(`chat.digest.kind.${item.kind}`)}</span> {item.text}
        <a className="ch-catchup-link" onClick={onClose} href={conversationHref({ conversation: conversation.id, thread: item.thread }, inHome)} aria-label={t("chat.digest.openThread")}><MessageCircleReply size={16}/></a></li>)}</ul>
      <footer><small>{displayDate(latest.at, locale, { dateStyle: "medium", timeStyle: "short" })}</small></footer>
    </div>}
    {error && <p className="ch-error" role="alert">{error}</p>}
  </section>;
}
