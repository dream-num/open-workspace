import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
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
    <p><a href={`#/mail/${encodeURIComponent(mail.mailbox)}/all/${encodeURIComponent(mail.message)}`}><UserText>{mail.subject || t("copilot.followup.thread")}</UserText></a></p>
    <blockquote><UserText>{mail.excerpt}</UserText></blockquote>
    <a href={`#/calendar/tasks/item/${encodeURIComponent(mail.item)}`}>{t("copilot.followup.task")}</a>
    {mail.recipients.length > 0 && <div>
      <p>{t("copilot.followup.to", { recipients: mail.recipients.join(", ") })}</p>
      <label>{t("copilot.followup.reply")}<textarea value={text} maxLength={4000} onChange={event => { setText(event.target.value); setRequest(""); }}/></label>
      {request ? <a href={requestPage(request)}>{t("copilot.work.openRequest")}</a>
        : <button type="button" disabled={busy || !text.trim()} onClick={() => void propose()}>{t("copilot.followup.review")}</button>}
      {error && <p role="alert">{error}</p>}
    </div>}
  </>;
}
