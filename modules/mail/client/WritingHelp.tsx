import { useState } from "react";
import type { Availability } from "@open-workspace/core/capability";
import { MAIL_WRITING_PROMPT_LIMIT } from "@open-workspace/mail-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Sparkles } from "@open-workspace/client-core/ui/icons";
import { mailApi } from "./api";

export function WritingHelp({ mailbox, availability, insert }: { mailbox: string; availability?: Availability; insert(text: string): void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [working, setWorking] = useState(false);
  const [proposal, setProposal] = useState<{ text: string; notices: string[] }>();
  const [problem, setProblem] = useState("");
  const reason = availability?.state === "ready" ? undefined : availability?.reason || t("mail.writing.unavailable");

  async function generate() {
    if (working || !prompt.trim() || reason) return;
    setWorking(true);
    setProblem("");
    try { setProposal(await mailApi.suggestDraft(mailbox, prompt)); }
    catch (error) { setProblem(errorText(error)); }
    finally { setWorking(false); }
  }

  return <>
    <button type="button" className="ml-round" disabled={Boolean(reason)} aria-label={t("mail.writing.title")}
      title={reason ?? t("mail.writing.title")} aria-expanded={open} onClick={() => setOpen(!open)}><Sparkles size={20}/></button>
    {open && <section className="ml-writing" aria-label={t("mail.writing.title")}>
      <label>{t("mail.writing.prompt")}<textarea autoFocus value={prompt} maxLength={MAIL_WRITING_PROMPT_LIMIT} disabled={working}
        onChange={event => { setPrompt(event.target.value); setProposal(undefined); setProblem(""); }}/></label>
      {proposal && <><p className="ml-writing-proposal">{proposal.text}</p>{proposal.notices.map(notice => <p key={notice}>{notice}</p>)}</>}
      {problem && <p role="alert">{problem}</p>}
      <div><button type="button" className="ml-text-button" disabled={working || !prompt.trim()} onClick={() => void generate()}>
        {t(working ? "mail.writing.working" : "mail.writing.generate")}</button>
      {proposal && <button type="button" className="ml-text-button" disabled={working} onClick={() => insert(proposal.text)}>{t("mail.writing.insert")}</button>}
      <button type="button" className="ml-text-button" onClick={() => setOpen(false)}>{t("mail.read.close")}</button></div>
    </section>}
  </>;
}
