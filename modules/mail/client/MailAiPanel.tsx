import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { displayMoney } from "@open-workspace/client-core/localization";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Availability } from "@open-workspace/core/capability";
import { MAIL_AI_QUESTION_LIMIT, type MailAiAskResult, type MailAiCrmContextResult } from "@open-workspace/mail-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { RefreshCw, Search, X } from "@open-workspace/client-core/ui/icons";
import { mailApi } from "./api";

/*
 * Mail AI Side Panel (BP24; MAI-002, MAI-005):
 * - Thread & mailbox Q&A with grounded citations linked directly to readable emails
 * - Live CRM contact, account, opportunity & activity context via unified X6/X8 OUTSIDE_CONNECTIONS_PORT
 * - Clear disabled-with-reason banner when Mail AI assistant is disabled/unconfigured and clear guidance when no CRM connector exists
 */

export function MailAiPanel({
  mailbox,
  messageId,
  subject,
  assistant,
  onClose,
}: {
  mailbox: string;
  messageId?: string;
  subject?: string;
  assistant?: Availability;
  onClose: () => void;
}) {
  const t = useT();
  const ready = assistant?.state === "ready";
  const assistantReason = ready ? undefined : assistant?.reason || t("mail.ai.unavailable");

  const [scope, setScope] = useState<"thread" | "mailbox">(messageId ? "thread" : "mailbox");
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [qa, setQa] = useState<MailAiAskResult>();
  const [qaProblem, setQaProblem] = useState("");

  const [crmLoading, setCrmLoading] = useState(false);
  const [crm, setCrm] = useState<MailAiCrmContextResult>();
  const [crmProblem, setCrmProblem] = useState("");
  const [crmSearch, setCrmSearch] = useState("");
  const crmRequest = useRef(0);

  useEffect(() => {
    setScope(messageId ? "thread" : "mailbox");
    setQa(undefined);
    setQaProblem("");
  }, [mailbox, messageId]);

  const loadCrm = useCallback((extraQuery?: string) => {
    const request = ++crmRequest.current;
    setCrmLoading(true);
    setCrmProblem("");
    const queryText = extraQuery?.trim();
    const looksLikeEmail = Boolean(queryText && queryText.includes("@"));
    void mailApi.aiCrmContext({
      mailbox,
      ...(messageId && !queryText ? { message: messageId } : {}),
      ...(looksLikeEmail ? { email: queryText } : queryText ? { query: queryText } : {}),
    }).then(
      (result) => { if (request === crmRequest.current) setCrm(result); },
      (failure) => { if (request === crmRequest.current) setCrmProblem(errorText(failure)); },
    ).finally(() => { if (request === crmRequest.current) setCrmLoading(false); });
    return () => { crmRequest.current++; };
  }, [mailbox, messageId]);

  useEffect(() => loadCrm(), [loadCrm]);

  async function submitQuestion(event: FormEvent) {
    event.preventDefault();
    if (asking || assistantReason || !question.trim()) return;
    setAsking(true);
    setQaProblem("");
    try {
      const result = await mailApi.aiAsk({
        mailbox,
        question: question.trim(),
        ...(scope === "thread" && messageId ? { message: messageId } : {}),
        includeCrmContext: true,
      });
      setQa(result);
    } catch (failure) {
      setQaProblem(errorText(failure));
    } finally {
      setAsking(false);
    }
  }

  function submitCrmSearch(event: FormEvent) {
    event.preventDefault();
    loadCrm(crmSearch);
  }

  const hasCrmRecords = Boolean(crm?.results.some((item) =>
    item.contacts.length || item.accounts.length || item.opportunities.length || item.activities.length));

  return <aside className="ml-ai-panel" aria-label={t("mail.ai.panel.title")}>
    <header className="ml-ai-panel-head">
      <div className="ml-ai-panel-title">
        <AgentEntryMark size={18}/>
        <h2>{t("mail.ai.panel.title")}</h2>
      </div>
      <button type="button" className="ml-round small" aria-label={t("mail.read.close")} title={t("mail.read.close")} onClick={onClose}>
        <X size={16}/>
      </button>
    </header>

    <div className="ml-ai-panel-body">
      <section className="ml-ai-section" aria-label={t("mail.ai.ask.title")}>
        <h3>{t("mail.ai.ask.title")}</h3>
        {messageId && <div className="ml-ai-scope" role="group" aria-label={t("mail.ai.ask.scope")}>
          <button type="button" className={`ml-ai-chip ${scope === "thread" ? "active" : ""}`} aria-pressed={scope === "thread"} onClick={() => setScope("thread")}>
            {t("mail.ai.ask.scopeThread")}
          </button>
          <button type="button" className={`ml-ai-chip ${scope === "mailbox" ? "active" : ""}`} aria-pressed={scope === "mailbox"} onClick={() => setScope("mailbox")}>
            {t("mail.ai.ask.scopeMailbox")}
          </button>
        </div>}
        {scope === "thread" && subject && <p className="ml-muted ml-ai-context-label">{t("mail.ai.ask.openThread", { subject })}</p>}
        {assistantReason && <p className="ml-ai-disabled-note" role="status">{assistantReason}</p>}
        <form className="ml-ai-ask-form" onSubmit={(event) => void submitQuestion(event)}>
          <label className="ml-visually-hidden" htmlFor="ml-ai-question">{t("mail.ai.ask.placeholder")}</label>
          <textarea id="ml-ai-question" rows={2} maxLength={MAIL_AI_QUESTION_LIMIT} disabled={Boolean(assistantReason) || asking}
            placeholder={t(scope === "thread" && messageId ? "mail.ai.ask.placeholderThread" : "mail.ai.ask.placeholder")}
            value={question} onChange={(event) => setQuestion(event.target.value)}/>
          <button type="submit" className="ml-filled" disabled={Boolean(assistantReason) || asking || !question.trim()}>
            {t(asking ? "mail.ai.ask.working" : "mail.ai.ask.submit")}
          </button>
        </form>
        {qaProblem && <p className="ml-problem" role="alert">{qaProblem}</p>}
        {qa && <article className="ml-ai-answer" aria-label={t("mail.ai.ask.answer")}>
          <p>{qa.answer}</p>
          {qa.citations.length > 0 && <div className="ml-ai-citations">
            <h4>{t("mail.ai.ask.citations")}</h4>
            <ul>
              {qa.citations.map((cite) => <li key={cite.message}>
                <a href={`#/mail/${encodeURIComponent(cite.mailbox)}/all/${encodeURIComponent(cite.message)}`}>
                  <strong>{cite.subject || t("mail.web.noSubject")}</strong>
                  <span className="ml-muted">{cite.from}</span>
                  <span>{cite.excerpt}</span>
                </a>
              </li>)}
            </ul>
          </div>}
        </article>}
      </section>

      <section className="ml-ai-section" aria-label={t("mail.ai.crm.title")}>
        <header className="ml-ai-section-head">
          <h3>{t("mail.ai.crm.title")}</h3>
          <button type="button" className="ml-round small" aria-label={t("mail.ai.crm.refresh")} title={t("mail.ai.crm.refresh")}
            disabled={crmLoading} onClick={() => loadCrm(crmSearch)}>
            <RefreshCw size={16}/>
          </button>
        </header>
        {crmLoading && <LoadingBar label={t("mail.ai.crm.loading")}/>}
        {crmProblem && <p className="ml-problem" role="alert">{crmProblem}</p>}
        {crm && !crm.configured && <div className="ml-ai-crm-empty">
          <p className="ml-muted">{crm.reason || t("mail.ai.crm.unconfigured")}</p>
          <a className="ml-text-button" href="#/copilot">{t("mail.ai.crm.openConnectors")}</a>
        </div>}
        {crm && crm.configured && <>
          <form className="ml-ai-crm-search" onSubmit={submitCrmSearch}>
            <Search size={16} aria-hidden="true"/>
            <input type="search" aria-label={t("mail.ai.crm.searchLabel")} placeholder={t("mail.ai.crm.searchPlaceholder")}
              value={crmSearch} onChange={(event) => setCrmSearch(event.target.value)}/>
            <button type="submit" className="ml-text-button" disabled={crmLoading}>{t("mail.web.search")}</button>
          </form>
          {!hasCrmRecords && !crmLoading && <p className="ml-muted">{t("mail.ai.crm.noMatches")}</p>}
          {crm.results.map((entry) => <div key={entry.connectorId} className="ml-ai-crm-source">
            <header className="ml-ai-crm-source-head">
              <strong>{entry.connectorName}</strong>
              {entry.vendorLabel && <span className="ml-ai-badge">{entry.vendorLabel}</span>}
            </header>
            {entry.contacts.length > 0 && <div className="ml-ai-crm-group">
              <h4>{t("mail.ai.crm.contacts")}</h4>
              <ul>
                {entry.contacts.map((contact) => <li key={contact.id}>
                  <strong>{contact.name}</strong>
                  {contact.title && <span className="ml-muted">{contact.title}</span>}
                  {contact.email && <span className="ml-muted">{contact.email}</span>}
                  {contact.accountName && <span className="ml-muted">{contact.accountName}</span>}
                </li>)}
              </ul>
            </div>}
            {entry.accounts.length > 0 && <div className="ml-ai-crm-group">
              <h4>{t("mail.ai.crm.accounts")}</h4>
              <ul>
                {entry.accounts.map((account) => <li key={account.id}>
                  <strong>{account.name}</strong>
                  {account.stage && <span className="ml-ai-meta">{account.stage}</span>}
                  {account.industry && <span className="ml-muted">{account.industry}</span>}
                </li>)}
              </ul>
            </div>}
            {entry.opportunities.length > 0 && <div className="ml-ai-crm-group">
              <h4>{t("mail.ai.crm.opportunities")}</h4>
              <ul>
                {entry.opportunities.map((opp) => <li key={opp.id}>
                  <strong>{opp.name}</strong>
                  <span className="ml-ai-meta">{opp.stage}</span>
                  {opp.amount !== undefined && <span className="ml-muted">{displayMoney(opp.amount, opp.currency ?? "USD")}</span>}
                  {opp.closeDate && <span className="ml-muted">{opp.closeDate}</span>}
                </li>)}
              </ul>
            </div>}
            {entry.activities.length > 0 && <div className="ml-ai-crm-group">
              <h4>{t("mail.ai.crm.activities")}</h4>
              <ul>
                {entry.activities.map((activity) => <li key={activity.id}>
                  <span className="ml-ai-meta">{activity.kind}</span>
                  <span>{activity.summary}</span>
                </li>)}
              </ul>
            </div>}
          </div>)}
        </>}
      </section>
    </div>
  </aside>;
}
