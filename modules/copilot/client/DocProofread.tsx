import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { capability } from "./availability";
import { docRevisionNow, type OpenDoc } from "./DocDraft";

/*
 * Structured document proofreading in Docs and Smart Docs (BP28; SAI-005): analyzes the saved document, displays
 * categorized grammar, spelling, punctuation and clarity suggestions with individual accept/dismiss toggles, and
 * applies accepted corrections in one collaborative changeset at the saved revision.
 */

interface Suggestion {
  id: string;
  category: "grammar" | "spelling" | "punctuation" | "clarity";
  original: string;
  replacement: string;
  explanation: string;
}

interface ProofreadAnswer {
  applied: boolean;
  revision: number;
  changed: boolean;
  suggestions: Suggestion[];
  correctedText: string;
  notices?: string[];
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DocProofread({ doc, onClose }: { doc: OpenDoc; onClose(): void }) {
  const t = useT();
  const [focus, setFocus] = useState("");
  const [review, setReview] = useState<{ answer: ProofreadAnswer; revision: number }>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"checking" | "applying">();
  const [error, setError] = useState<string>();
  const [applied, setApplied] = useState(false);

  async function check() {
    const now = docRevisionNow(doc);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("checking");
    setError(undefined);
    try {
      const answer = await callCapability<ProofreadAnswer>(capability("office.doc.proofread"), {
        id: doc.id,
        expectedRevision: now.revision,
        apply: false,
        ...(focus.trim() ? { focus: focus.trim() } : {}),
      });
      setReview({ answer, revision: now.revision });
      setSelected(new Set(answer.suggestions.map((item) => item.id)));
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  async function apply() {
    if (!review) return;
    setBusy("applying");
    setError(undefined);
    try {
      const { suggestions, correctedText } = review.answer;
      const chosen = suggestions.filter((item) => selected.has(item.id));
      const allChosen = suggestions.length > 0 && chosen.length === suggestions.length;
      const payload = allChosen || !suggestions.length
        ? { id: doc.id, expectedRevision: review.revision, apply: true, correctedText }
        : {
          id: doc.id,
          expectedRevision: review.revision,
          apply: true,
          accepted: chosen.map(({ original, replacement }) => ({ original, replacement })),
        };
      await callCapability<ProofreadAnswer>(capability("office.doc.proofread"), payload);
      setApplied(true);
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (applied) return <section className="cp-plan" aria-label={t("copilot.docProofread.title")}>
    <h2 className="cp-plan-title">{t("copilot.docProofread.title")}</h2>
    <p role="status">{t("copilot.docProofread.applied")}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  const canApply = Boolean(review && review.answer.changed && (review.answer.suggestions.length === 0 || selected.size > 0));

  return <section className="cp-plan" aria-label={t("copilot.docProofread.title")}>
    <h2 className="cp-plan-title">{t("copilot.docProofread.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.docProofread.focus")}</span>
      <input type="text" value={focus} maxLength={1000} disabled={Boolean(busy)} placeholder={t("copilot.docProofread.focusExample")} onChange={(event) => setFocus(event.target.value)}/>
    </label>
    {review && !review.answer.changed && <p role="status">{t("copilot.doc.noCorrections")}</p>}
    {review && review.answer.changed && <article className="cp-doc-preview" aria-label={t("copilot.docProofread.suggestions")}>
      <ul className="cp-proofread-list">
        {review.answer.suggestions.map((item) => <li key={item.id} className="cp-proofread-item">
          <label className="cp-plan-check">
            <input type="checkbox" checked={selected.has(item.id)} disabled={Boolean(busy)} onChange={() => toggle(item.id)}/>
            <span className="cp-narration-badge">{t(`copilot.docProofread.category.${item.category}`)}</span>
          </label>
          <p className="cp-proofread-diff"><del>{item.original}</del> → <ins>{item.replacement}</ins></p>
          <p className="cp-plan-note">{item.explanation}</p>
        </li>)}
      </ul>
      {review.answer.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "applying" ? "copilot.docProofread.applying" : "copilot.docProofread.checking")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void check()}>{t(review ? "copilot.docDraft.again" : "copilot.docProofread.check")}</button>
      {canApply && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void apply()}>{t("copilot.docProofread.applySelected")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "applying"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
