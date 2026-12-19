import { displayDateFormatter } from "@open-workspace/client-core/model";
import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Trash2 } from "@open-workspace/client-core/ui/icons";
import type { SessionSummary } from "@open-workspace/copilot-contracts";
import { open, remove, useConversation } from "./store";

/** The person's conversations, the latest first: one opens it, the bin deletes it for good. */
export function History({ onOpen }: { onOpen?: () => void }) {
  const t = useT();
  const locale = useLocale();
  const current = useConversation().session;
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const load = () => callCapability<SessionSummary[]>("copilot.session.list", { limit: 50 }).then(setSessions, () => setSessions([]));
  useEffect(() => { void load(); }, [current]);
  if (!sessions) return <LoadingBar label={t("copilot.loading")}/>;
  if (!sessions.length) return <p className="cp-history-empty">{t("copilot.noConversations")}</p>;
  const when = displayDateFormatter(locale, { dateStyle: "medium", timeStyle: "short" });
  return <ul className="cp-history" aria-label={t("copilot.conversations")}>
    {sessions.map((session) => <li key={session.id} aria-current={session.id === current ? "true" : undefined}>
      <button type="button" className="cp-history-open" onClick={() => { void open(session.id); onOpen?.(); }}>
        <span className="cp-history-title">{session.title}</span><span className="cp-history-when">{when(session.updatedAt)}</span>
      </button>
      <button type="button" className="cp-icon" aria-label={t("copilot.deleteConversation", { title: session.title })} title={t("copilot.deleteConversation", { title: session.title })}
        onClick={() => void remove(session.id).then(load)}><Trash2 size={20}/></button>
    </li>)}
  </ul>;
}
