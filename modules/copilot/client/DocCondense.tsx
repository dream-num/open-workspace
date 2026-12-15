import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { capability } from "./availability";
import { docRevisionNow, type OpenDoc } from "./DocDraft";

/*
 * Condense a document in Docs and Smart Docs (BP28; SAI-006): generates a concise, bulleted or executive summary
 * with word-count reduction preview before inserting or replacing at the saved revision.
 */

type CondenseStyle = "concise" | "bullets" | "executive";
interface DocBlock { kind: "heading" | "paragraph"; level?: number; text: string }
interface CondenseAnswer {
  applied: boolean;
  revision: number;
  originalWords: number;
  condensedWords: number;
  condensed: { blocks: DocBlock[]; text: string };
  notices?: string[];
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DocCondense({ doc, onClose }: { doc: OpenDoc; onClose(): void }) {
  const t = useT();
  const [style, setStyle] = useState<CondenseStyle>("concise");
  const [instructions, setInstructions] = useState("");
  const [preview, setPreview] = useState<{ answer: CondenseAnswer; revision: number; beforeParagraph?: string }>();
  const [busy, setBusy] = useState<"condensing" | "applying">();
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<"insert" | "replace">();

  async function ask() {
    const now = docRevisionNow(doc);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("condensing");
    setError(undefined);
    try {
      const answer = await callCapability<CondenseAnswer>(capability("office.doc.condense"), {
        id: doc.id,
        expectedRevision: now.revision,
        style,
        apply: false,
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      });
      setPreview({ answer, revision: now.revision, ...(now.beforeParagraph ? { beforeParagraph: now.beforeParagraph } : {}) });
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  async function place(mode: "insert" | "replace") {
    if (!preview) return;
    setBusy("applying");
    setError(undefined);
    try {
      await callCapability<CondenseAnswer>(capability("office.doc.condense"), {
        id: doc.id,
        expectedRevision: preview.revision,
        mode,
        apply: true,
        blocks: preview.answer.condensed.blocks,
        ...(mode === "insert" && preview.beforeParagraph ? { beforeParagraph: preview.beforeParagraph } : {}),
      });
      setDone(mode);
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  if (done) return <section className="cp-plan" aria-label={t("copilot.docCondense.title")}>
    <h2 className="cp-plan-title">{t("copilot.docCondense.title")}</h2>
    <p role="status">{t(done === "replace" ? "copilot.docCondense.replaced" : "copilot.docCondense.inserted")}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.docCondense.title")}>
    <h2 className="cp-plan-title">{t("copilot.docCondense.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.docCondense.style")}</span>
      <SelectControl value={style} disabled={Boolean(busy)} onChange={(event) => setStyle(event.target.value as CondenseStyle)}>
        <option value="concise">{t("copilot.docCondense.style.concise")}</option>
        <option value="bullets">{t("copilot.docCondense.style.bullets")}</option>
        <option value="executive">{t("copilot.docCondense.style.executive")}</option>
      </SelectControl>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.docCondense.instructions")}</span>
      <input type="text" value={instructions} maxLength={1000} disabled={Boolean(busy)} placeholder={t("copilot.docCondense.instructionsExample")} onChange={(event) => setInstructions(event.target.value)}/>
    </label>
    {preview && <article className="cp-doc-preview" aria-label={t("copilot.docCondense.preview")}>
      <p className="cp-plan-note">{t("copilot.docCondense.wordCounts", { before: preview.answer.originalWords, after: preview.answer.condensedWords })}</p>
      {preview.answer.condensed.blocks.map((block, index) => block.kind === "heading"
        ? <h4 key={index}>{block.text}</h4>
        : <p key={index}>{block.text}</p>)}
      {preview.answer.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "applying" ? "copilot.docDraft.placing" : "copilot.docCondense.working")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void ask()}>{t(preview ? "copilot.docDraft.again" : "copilot.docCondense.run")}</button>
      {preview && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void place("insert")}>{t("copilot.docDraft.insert")}</button>}
      {preview && <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void place("replace")}>{t("copilot.docDraft.replace")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "applying"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
