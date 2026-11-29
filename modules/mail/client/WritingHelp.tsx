import { useRef, useState } from "react";
import type { Availability } from "@open-workspace/core/capability";
import { MAIL_PROOFREAD_BODY_LIMIT, MAIL_WRITING_PROMPT_LIMIT } from "@open-workspace/mail-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Sparkles } from "@open-workspace/client-core/ui/icons";
import { mailApi } from "./api";

export function WritingHelp({ mailbox, body, availability, insert, replace }: {
  mailbox: string; body: string; availability?: Availability; insert(text: string): void; replace(text: string): void;
}) {
  const t = useT();
  const [mode, setMode] = useState<"write" | "proofread">();
  const [prompt, setPrompt] = useState("");
  const [working, setWorking] = useState(false);
  const [proposal, setProposal] = useState<{ text: string; notices: string[] }>();
  const [problem, setProblem] = useState("");
  const currentRequest = useRef(0);
  const reason = availability?.state === "ready" ? undefined : availability?.reason || t("mail.writing.unavailable");
  // JSON Schema counts Unicode code points. Two UTF-16 units per point bound the only scan needed.
  const tooLong = body.length > 2 * MAIL_PROOFREAD_BODY_LIMIT ||
    (body.length > MAIL_PROOFREAD_BODY_LIMIT && Array.from(body).length > MAIL_PROOFREAD_BODY_LIMIT);

  function close() {
    currentRequest.current++;
    setMode(undefined);
    setProposal(undefined);
    setWorking(false);
    setProblem("");
  }
  async function generate(action: "write" | "proofread") {
    if (working || reason || (action === "write" ? !prompt.trim() : !body.trim() || tooLong)) return;
    const request = ++currentRequest.current;
    setMode(action);
    setWorking(true);
    setProposal(undefined);
    setProblem("");
    try {
      const answer = action === "write" ? await mailApi.suggestDraft(mailbox, prompt) : await mailApi.proofreadDraft(mailbox, body);
      if (request === currentRequest.current) setProposal(answer);
    } catch (error) { if (request === currentRequest.current) setProblem(errorText(error)); }
    finally { if (request === currentRequest.current) setWorking(false); }
  }

  return <>
    <button type="button" className="ml-round" disabled={Boolean(reason)} aria-label={t("mail.writing.title")}
      title={reason ?? t("mail.writing.title")} aria-expanded={Boolean(mode)} onClick={() => mode ? close() : setMode("write")}><Sparkles size={20}/></button>
    {mode && !reason && <section className="ml-writing" aria-label={t(mode === "proofread" ? "mail.writing.proofread" : "mail.writing.title")}>
      {mode === "write" ? <label>{t("mail.writing.prompt")}<textarea autoFocus value={prompt} maxLength={MAIL_WRITING_PROMPT_LIMIT} disabled={working}
        onChange={event => { setPrompt(event.target.value); setProposal(undefined); setProblem(""); }}/></label>
        : <><strong>{t("mail.writing.original")}</strong><p className="ml-writing-proposal">{body}</p></>}
      {mode === "proofread" && working && <p role="status">{t("mail.writing.checking")}</p>}
      {proposal && <>
        {mode === "proofread" && <strong>{t(proposal.text === body ? "mail.writing.unchanged" : "mail.writing.corrected")}</strong>}
        {(mode === "write" || proposal.text !== body) && <p className="ml-writing-proposal">{proposal.text}</p>}
        {proposal.notices.map(notice => <p key={notice}>{notice}</p>)}
      </>}
      {problem && <p role="alert">{problem}</p>}
      {mode === "write" && tooLong && <p>{t("mail.writing.tooLong", { count: MAIL_PROOFREAD_BODY_LIMIT })}</p>}
      <div>{mode === "write" && <>
        <button type="button" className="ml-text-button" disabled={working || !prompt.trim()} onClick={() => void generate("write")}>
          {t(working ? "mail.writing.working" : "mail.writing.generate")}</button>
        {body.trim() && <button type="button" className="ml-text-button" disabled={working || tooLong}
          onClick={() => void generate("proofread")}>{t("mail.writing.proofread")}</button>}
      </>}
      {proposal && mode === "write" && <button type="button" className="ml-text-button" onClick={() => insert(proposal.text)}>{t("mail.writing.insert")}</button>}
      {proposal && mode === "proofread" && proposal.text !== body && <button type="button" className="ml-text-button" onClick={() => { replace(proposal.text); close(); }}>{t("mail.writing.apply")}</button>}
      <button type="button" className="ml-text-button" onClick={close}>{t("mail.read.close")}</button></div>
    </section>}
  </>;
}
