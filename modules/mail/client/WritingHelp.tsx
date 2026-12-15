import { Fragment, useRef, useState } from "react";
import type { Availability } from "@open-workspace/core/capability";
import { MAIL_PROOFREAD_BODY_LIMIT, MAIL_WRITING_PROMPT_LIMIT, type MailAiDraftAction, type MailCorrection } from "@open-workspace/mail-contracts";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { mailApi } from "./api";

const REFINEMENTS: Exclude<MailAiDraftAction, "draft">[] = ["formalize", "elaborate", "shorten", "polish"];

export function WritingHelp({ mailbox, body, subject, recipients, availability, insert, replace }: {
  mailbox: string; body: string; subject?: string; recipients?: string[]; availability?: Availability; insert(text: string): void; replace(text: string): void;
}) {
  const t = useT();
  const [mode, setMode] = useState<"write" | "proofread" | "refine">();
  const [prompt, setPrompt] = useState("");
  const [working, setWorking] = useState(false);
  const [proposal, setProposal] = useState<{ text: string; notices: string[]; changes?: MailCorrection[]; action?: MailAiDraftAction }>();
  const [skipped, setSkipped] = useState<Set<number>>(() => new Set());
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
    setSkipped(new Set());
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

  async function refine(action: Exclude<MailAiDraftAction, "draft">) {
    if (working || reason || !body.trim()) return;
    const request = ++currentRequest.current;
    setMode("refine");
    setWorking(true);
    setProposal(undefined);
    setProblem("");
    try {
      const answer = await mailApi.aiDraft({
        mailbox,
        action,
        body,
        ...(subject?.trim() ? { subject: subject.trim() } : {}),
        ...(recipients?.length ? { recipients } : {}),
      });
      if (request === currentRequest.current) setProposal({ text: answer.text, notices: answer.notices, action: answer.action });
    } catch (error) { if (request === currentRequest.current) setProblem(errorText(error)); }
    finally { if (request === currentRequest.current) setWorking(false); }
  }

  const changes = proposal?.changes ?? [];
  const parts = changes.map((change, index) => ({
    gap: body.slice(index ? changes[index - 1].end : 0, change.start),
    original: body.slice(change.start, change.end),
    replacement: change.replacement,
  }));
  const tail = body.slice(changes.at(-1)?.end ?? 0);
  const selected = parts.map((part, i) => part.gap + (skipped.has(i) ? part.original : part.replacement)).join("") + tail;
  function toggle(index: number) {
    setSkipped(current => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  return <>
    <button type="button" className="ml-round" disabled={Boolean(reason)} aria-label={t("mail.writing.title")}
      title={reason ?? t("mail.writing.title")} aria-expanded={Boolean(mode)} onClick={() => mode ? close() : setMode("write")}><AgentEntryMark size={20}/></button>
    {mode && !reason && <section className="ml-writing" aria-label={t(mode === "proofread" ? "mail.writing.proofread" : "mail.writing.title")}>
      {mode === "write" ? <label>{t("mail.writing.prompt")}<textarea autoFocus value={prompt} maxLength={MAIL_WRITING_PROMPT_LIMIT} disabled={working}
        onChange={event => { setPrompt(event.target.value); setProposal(undefined); setProblem(""); }}/></label>
        : mode === "refine" ? <><strong>{t(proposal?.action ? `mail.ai.refine.${proposal.action}` : "mail.ai.refine.title")}</strong>
          {working && <p role="status">{t("mail.writing.working")}</p>}</>
        : <><strong>{t("mail.writing.original")}</strong>
          {parts.length > 0 && <p>{t("mail.writing.chooseCorrections")}</p>}
          <p className="ml-writing-proposal">{parts.map((part, i) => {
            const before = part.original.trim() || t("mail.writing.space");
            const after = part.replacement.trim() || t("mail.writing.space");
            const label = part.original && part.replacement ? t("mail.writing.replaceWord", { before, after })
              : part.original ? t("mail.writing.removeWord", { before }) : t("mail.writing.addWord", { after });
            return <Fragment key={i}>{part.gap}<button type="button" className="ml-correction" aria-pressed={!skipped.has(i)} aria-label={label}
              title={label} onClick={() => toggle(i)}>{part.original || "+"}</button></Fragment>;
          })}{tail}</p></>}
      {mode === "proofread" && working && <p role="status">{t("mail.writing.checking")}</p>}
      {proposal && <>
        {mode === "proofread" && <strong>{t(proposal.text === body ? "mail.writing.unchanged" : "mail.writing.corrected")}</strong>}
        {(mode === "write" || mode === "refine" || proposal.text !== body) && <p className="ml-writing-proposal">{mode === "proofread" ? selected : proposal.text}</p>}
        {proposal.notices.map(notice => <p key={notice}>{notice}</p>)}
      </>}
      {problem && <p role="alert">{problem}</p>}
      {mode === "write" && tooLong && <p>{t("mail.writing.tooLong", { count: MAIL_PROOFREAD_BODY_LIMIT })}</p>}
      {mode === "write" && body.trim() && <div className="ml-writing-refine-row" role="group" aria-label={t("mail.ai.refine.title")}>
        {REFINEMENTS.map((action) => <button key={action} type="button" className="ml-ai-chip" disabled={working}
          onClick={() => void refine(action)}>{t(`mail.ai.refine.${action}`)}</button>)}
      </div>}
      <div className="ml-writing-actions">{mode === "write" && <>
        <button type="button" className="ml-text-button" disabled={working || !prompt.trim()} onClick={() => void generate("write")}>
          {t(working ? "mail.writing.working" : "mail.writing.generate")}</button>
        {body.trim() && <button type="button" className="ml-text-button" disabled={working || tooLong}
          onClick={() => void generate("proofread")}>{t("mail.writing.proofread")}</button>}
      </>}
      {proposal && mode === "write" && <button type="button" className="ml-text-button" onClick={() => insert(proposal.text)}>{t("mail.writing.insert")}</button>}
      {proposal && mode === "refine" && <>
        <button type="button" className="ml-text-button" onClick={() => { replace(proposal.text); close(); }}>{t("mail.ai.refine.replace")}</button>
        <button type="button" className="ml-text-button" onClick={() => { insert(proposal.text); close(); }}>{t("mail.writing.insert")}</button>
      </>}
      {proposal && mode === "proofread" && proposal.text !== body && <button type="button" className="ml-text-button" disabled={selected === body} onClick={() => { replace(selected); close(); }}>{t("mail.writing.apply")}</button>}
      <button type="button" className="ml-text-button" onClick={close}>{t("mail.read.close")}</button></div>
    </section>}
  </>;
}
