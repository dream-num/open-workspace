import { useEffect, useState } from "react";
import type { PdfAskResult, PdfSpokenResult } from "@open-workspace/core/drive-ai";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { filesChanged } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { Answer } from "./Answer";
import { capability } from "./availability";

/*
 * Drive PDF AI panel (BP32; DRV-BP-001, DRV-BP-002):
 *   - Ask grounded questions about a PDF or summarize it with 1-based page citations.
 *   - Generate and play a spoken audio summary of a PDF, optionally saving the audio beside it.
 */

export interface SelectedPdf {
  id: string;
  name: string;
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DrivePdfPanel({ file, initialMode, askReason, spokenReason, onClose }: {
  file: SelectedPdf;
  initialMode: "ask" | "spoken";
  askReason?: string;
  spokenReason?: string;
  onClose(): void;
}) {
  const t = useT();
  const [mode, setMode] = useState<"ask" | "spoken">(initialMode);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [askResult, setAskResult] = useState<PdfAskResult>();
  const [speaking, setSpeaking] = useState(false);
  const [saveToDrive, setSaveToDrive] = useState(false);
  const [spokenResult, setSpokenResult] = useState<PdfSpokenResult>();
  const [audioUrl, setAudioUrl] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode, file.id]);

  useEffect(() => {
    if (!spokenResult?.audio) {
      setAudioUrl(undefined);
      return;
    }
    const binary = atob(spokenResult.audio);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: spokenResult.mediaType }));
    setAudioUrl(url);
    return () => { URL.revokeObjectURL(url); };
  }, [spokenResult?.audio, spokenResult?.mediaType]);

  async function runAsk(kind: "ask" | "summarize") {
    const trimmed = question.trim();
    if (kind === "ask" && !trimmed) return;
    setAsking(true);
    setError(undefined);
    try {
      const answer = await callCapability<PdfAskResult>(capability("drive.pdf.ask"), {
        id: file.id,
        mode: kind,
        ...(kind === "ask" ? { question: trimmed } : {}),
      });
      setAskResult(answer);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setAsking(false);
    }
  }

  async function runSpoken() {
    setSpeaking(true);
    setError(undefined);
    try {
      const answer = await callCapability<PdfSpokenResult>(capability("drive.pdf.spoken"), {
        id: file.id,
        saveToDrive,
      });
      setSpokenResult(answer);
      if (answer.savedFile) filesChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSpeaking(false);
    }
  }

  return <section className="cp-plan" aria-label={t(mode === "spoken" ? "copilot.drivePdf.spokenTitle" : "copilot.drivePdf.askTitle")}>
    <h2 className="cp-plan-title">{t(mode === "spoken" ? "copilot.drivePdf.spokenTitle" : "copilot.drivePdf.askTitle")}</h2>
    <p className="cp-plan-note"><UserText>{file.name}</UserText></p>
    <div className="cp-drive-tabs" role="tablist" aria-label={t("copilot.drivePdf.modes")}>
      <button type="button" role="tab" aria-selected={mode === "ask"} className={`cp-chip ${mode === "ask" ? "cp-plan-approve" : ""}`}
        onClick={() => { setMode("ask"); setError(undefined); }}>{t("copilot.drivePdf.askTab")}</button>
      <button type="button" role="tab" aria-selected={mode === "spoken"} className={`cp-chip ${mode === "spoken" ? "cp-plan-approve" : ""}`}
        onClick={() => { setMode("spoken"); setError(undefined); }}>{t("copilot.drivePdf.spokenTab")}</button>
    </div>

    {mode === "ask" ? <>
      <form className="cp-drive-form" onSubmit={(event) => { event.preventDefault(); void runAsk("ask"); }}>
        <label className="cp-drive-label" htmlFor="cp-pdf-question">{t("copilot.drivePdf.questionLabel")}</label>
        <textarea id="cp-pdf-question" className="cp-drive-textarea" rows={2} value={question}
          disabled={asking || Boolean(askReason)}
          placeholder={t("copilot.drivePdf.questionPlaceholder")}
          onChange={(event) => setQuestion(event.target.value)}/>
        {askReason && <p className="cp-plan-note">{askReason}</p>}
        <div className="cp-plan-actions">
          <button type="submit" className="cp-chip cp-plan-approve" disabled={asking || Boolean(askReason) || !question.trim()}>
            {t("copilot.drivePdf.askSubmit")}
          </button>
          <button type="button" className="cp-chip" disabled={asking || Boolean(askReason)} onClick={() => void runAsk("summarize")}>
            {t("copilot.drivePdf.summarize")}
          </button>
          <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
        </div>
      </form>
      {asking && <p role="status">{t("copilot.drivePdf.asking")}</p>}
      {askResult && <article className="cp-spoken-card" aria-label={t("copilot.drivePdf.answerCard")}>
        <div className="cp-answer"><div className="cp-text"><Answer text={askResult.answer} scoped complete/></div></div>
        {askResult.citations.length > 0 && <div className="cp-drive-citations">
          <p className="cp-plan-note">{t("copilot.drivePdf.citations")}</p>
          <ul className="cp-spoken-sections">
            {askResult.citations.map((cite, index) => <li key={`${cite.page}-${index}`}>
              <strong>{t("copilot.drivePdf.pageBadge", { page: cite.page })}</strong>{" "}
              <span><UserText>{cite.excerpt}</UserText></span>
            </li>)}
          </ul>
        </div>}
        {askResult.notices?.map((notice, index) => <p key={index} className="cp-plan-note" role="status">{notice}</p>)}
      </article>}
    </> : <>
      <p className="cp-plan-note">{t("copilot.drivePdf.spokenIntro")}</p>
      <label className="cp-drive-check">
        <input type="checkbox" checked={saveToDrive} disabled={speaking || Boolean(spokenReason)}
          onChange={(event) => setSaveToDrive(event.target.checked)}/>
        <span>{t("copilot.drivePdf.saveAudio")}</span>
      </label>
      {spokenReason && <p className="cp-plan-note">{spokenReason}</p>}
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip cp-plan-approve" disabled={speaking || Boolean(spokenReason)} onClick={() => void runSpoken()}>
          {t("copilot.drivePdf.spokenCreate")}
        </button>
        <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
      </div>
      {speaking && <p role="status">{t("copilot.drivePdf.speaking")}</p>}
      {spokenResult && <article className="cp-spoken-card" aria-label={t("copilot.drivePdf.spokenCard")}>
        {audioUrl && <audio className="cp-spoken-player" controls src={audioUrl} aria-label={t("copilot.drivePdf.player")}/>}
        <div className="cp-answer"><div className="cp-text"><Answer text={spokenResult.summary} scoped complete/></div></div>
        {spokenResult.savedFile && <p className="cp-plan-note">
          <a className="cp-link" href={`#/file/${encodeURIComponent(spokenResult.savedFile.id)}`}>{spokenResult.savedFile.name}</a>
        </p>}
        {spokenResult.citations.length > 0 && <ul className="cp-spoken-sections">
          {spokenResult.citations.map((cite, index) => <li key={`${cite.page}-${index}`}>
            <strong>{t("copilot.drivePdf.pageBadge", { page: cite.page })}</strong>{" "}
            <span><UserText>{cite.excerpt}</UserText></span>
          </li>)}
        </ul>}
      </article>}
    </>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
  </section>;
}
