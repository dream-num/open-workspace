import { useEffect, useState } from "react";
import type { ConversationSummary } from "@open-workspace/chat-contracts";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { File, X } from "@open-workspace/client-core/ui/icons";
import { chatApi } from "./api";
import { conversationHref, useHomePane } from "./home-pane";

/*
 * Conversation + attached Drive files summary panel (BP33; CHT-BP-012).
 * Summarizes recent messages together with readable attached Drive files without modifying read positions.
 */

export function ConversationSummaryPanel({ conversationId, thread, onClose }: {
  conversationId: string;
  thread?: string;
  onClose(): void;
}) {
  const t = useT();
  const inHome = useHomePane();
  const [summary, setSummary] = useState<ConversationSummary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    void chatApi.summarize(conversationId, { ...(thread ? { thread } : {}), includeFiles: true })
      .then((result) => { if (live) setSummary(result); }, (failure) => { if (live) setError(errorText(failure)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [conversationId, thread]);

  return <aside className="ch-side ch-summary-panel" aria-label={t("chat.summary.title")}>
    <header>
      <h2><AgentEntryMark size={18}/> {t("chat.summary.title")}</h2>
      <button type="button" className="ch-icon-button" aria-label={t("chat.close")} title={t("chat.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="ch-summary-body">
      <p className="ch-note">{t("chat.catchUp.private")}</p>
      {loading && <p className="ch-note" role="status">{t("chat.summary.working")}</p>}
      {error && <p className="ch-error" role="alert">{error}</p>}
      {summary && !loading && <>
        <p className="ch-note">{t("chat.summary.stats", { messages: summary.messageCount, files: summary.includedFiles.length })}</p>
        {summary.points.length === 0
          ? <p className="ch-empty">{t("chat.summary.empty")}</p>
          : <ul className="ch-summary-points">
              {summary.points.map((point, index) => <li key={index}>
                <p>{point.text}</p>
                {point.links.length > 0 && <span className="ch-catchup-links">
                  {point.links.map((link, linkIndex) => (
                    <a key={link.message} onClick={inHome ? onClose : undefined} href={conversationHref({ conversation: conversationId, thread: link.thread, message: link.message }, inHome)}>
                      {t("chat.catchUp.source", { number: linkIndex + 1 })}
                    </a>
                  ))}
                </span>}
              </li>)}
            </ul>}
        {summary.includedFiles.length > 0 && <section className="ch-summary-files" aria-label={t("chat.summary.includedFiles")}>
          <h3>{t("chat.summary.includedFiles")}</h3>
          <ul>
            {summary.includedFiles.map((file) => <li key={file.id}>
              <File size={16} aria-hidden/><span>{file.name}</span>
            </li>)}
          </ul>
        </section>}
        {summary.skippedFiles > 0 && <p className="ch-note" role="status">{t("chat.summary.skippedFiles", { count: summary.skippedFiles })}</p>}
        {summary.notices?.map((notice, index) => <p key={index} className="ch-note">{notice}</p>)}
      </>}
    </div>
  </aside>;
}
