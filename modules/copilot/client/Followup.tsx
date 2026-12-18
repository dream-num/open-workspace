import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { TextArea } from "@open-workspace/client-core/ui/TextArea";
import { ArrowRight, ListChecks, Mail } from "@open-workspace/client-core/ui/icons";
import { requestPage } from "@open-workspace/core/request";
import type { AgentNotice } from "@open-workspace/copilot-contracts";

export function Followup({ notice, mail }: { notice: string; mail: NonNullable<AgentNotice["followup"]> }) {
  const t = useT();
  const [text, setText] = useState(mail.reply ?? "");
  const [busy, setBusy] = useState(false);
  const [request, setRequest] = useState("");
  const [error, setError] = useState("");
  async function propose() {
    setBusy(true);
    setError("");
    try {
      const answer = await callCapability<{ request: string }>("copilot.agent.followup.reply", { notice, recipients: mail.recipients, text });
      setRequest(answer.request);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }
  return <>
    <a className="cp-mail-subject" href={`#/mail/${encodeURIComponent(mail.mailbox)}/all/${encodeURIComponent(mail.message)}`}>
      <Mail size={20} aria-hidden/><UserText>{mail.subject || t("copilot.followup.thread")}</UserText>
    </a>
    <blockquote><UserText>{mail.excerpt}</UserText></blockquote>
    {mail.recipients.length > 0 && <div className="cp-mail-reply">
      <p><UserText>{t("copilot.followup.to", { recipients: mail.recipients.join(", ") })}</UserText></p>
      <TextArea className="cp-draft-field" label={t("copilot.followup.reply")} rows={4} value={text} maxLength={4000}
        readOnly={busy} error={error} onChange={event => { setText(event.target.value); setRequest(""); setError(""); }}/>
    </div>}
    <div className="cp-card-actions">
      <Button variant="text" icon={ListChecks} href={`#/calendar/tasks/item/${encodeURIComponent(mail.item)}`}>{t("copilot.followup.task")}</Button>
      {mail.recipients.length > 0 && (request
        ? <Button variant="filled" icon={ArrowRight} href={requestPage(request)}>{t("copilot.work.openRequest")}</Button>
        : <Button variant="filled" disabled={busy || !text.trim()} aria-busy={busy} onClick={() => void propose()}>{t("copilot.followup.review")}</Button>)}
    </div>
  </>;
}
