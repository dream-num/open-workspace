import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { Mail, Search } from "@open-workspace/client-core/ui/icons";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { capability } from "./availability";

type Answer = { found: false } | { found: true; excerpt: string; source: { mailbox: string; message: string; subject: string } };

/** Mail puts its resolved mailbox in its canonical route. Ordinary assistant context leaves that route out. */
export function routedMailbox() {
  const match = /^#\/mail\/([^/?]+)\//.exec(location.hash);
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]); } catch { return undefined; }
}

export function MailboxQuestion({ mailbox }: { mailbox: string }) {
  const t = useT();
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer>();
  const [failure, setFailure] = useState<string>();
  const [pending, setPending] = useState(false);
  async function ask() {
    if (pending || !question.trim() || routedMailbox() !== mailbox) return;
    setAnswer(undefined);
    setFailure(undefined);
    setPending(true);
    try {
      const result = await callCapability<Answer>(capability("copilot.mail.answer"), { mailbox, question: question.trim() });
      if (routedMailbox() === mailbox && (!result.found || result.source.mailbox === mailbox)) setAnswer(result);
    } catch (error) {
      if (routedMailbox() === mailbox) setFailure(error instanceof Error ? error.message : t("copilot.mail.historyError"));
    } finally { setPending(false); }
  }
  return <details className="cp-mail-question">
    <summary>{t("copilot.mail.history")}</summary>
    <Card className="cp-notice-card">
      <form className="cp-card-actions" onSubmit={event => { event.preventDefault(); void ask(); }}>
        <TextField label={t("copilot.mail.historyQuestion", { mailbox })} value={question} maxLength={2000} disabled={pending}
          onChange={event => { setQuestion(event.target.value); setAnswer(undefined); setFailure(undefined); }}/>
        <Button icon={Search} variant="tonal" type="submit" disabled={pending || !question.trim()}>{t("copilot.mail.historyAsk")}</Button>
      </form>
      {pending && <p className="cp-thinking" role="status">{t("copilot.mail.historySearching")}</p>}
      {failure && <p role="alert">{failure}</p>}
      {answer?.found === false && <p role="status">{t("copilot.mail.historyNone")}</p>}
      {answer?.found && <div role="status" className="cp-mail-result">
        <blockquote><UserText>{answer.excerpt}</UserText></blockquote>
        <a href={`#/mail/${encodeURIComponent(mailbox)}/all/${encodeURIComponent(answer.source.message)}`}>
          <Mail size={18} aria-hidden/><UserText>{t("copilot.mail.historySource", { subject: answer.source.subject || t("copilot.mail.historyUntitled") })}</UserText>
        </a>
      </div>}
    </Card>
  </details>;
}
