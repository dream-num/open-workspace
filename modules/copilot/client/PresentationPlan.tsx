import { useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { describeSurface } from "@open-workspace/client-core/surface";
import { openPresentation, presentationBlocked } from "@open-workspace/copilot-contracts";
import { capability } from "./availability";
import { DocumentSources } from "./DocumentSources";

/*
 * A presentation from instructions, in Slides' panel (BP19; GEN-001, GEN-002; docs/ui/copilot.md): what Gemini's
 * side panel does in three steps. The person describes the presentation and may add documents from Drive; the plan
 * comes back as steps they change, add to and delete, or have planned again; "Approve" makes the slides in the open
 * presentation at its saved revision as it is at that click, each with its speaker notes. Nothing is written before
 * then. Both steps are Office's capabilities, which a program calls the same way.
 *
 * The form belongs to the presentation it was opened on, by its id alone: the person may go on editing while the plan
 * is shown, and the revision is read again when they approve. Changes not saved yet hold the approval back, with why.
 */

interface Step { title: string; points: string[] }
interface Plan { title: string; slides: Step[]; notices?: string[] }
export interface OpenDeck { workspace: string; id: string }

/** The saved revision of the presentation the form belongs to, as its editor says it now, or why there is none. */
export function revisionNow(deck: OpenDeck): { revision: number; slide?: string } | { reason: string } {
  const surface = describeSurface();
  if (surface.surfaceId !== `slide:${deck.id}`) return { reason: "copilot.deck.notOpen" };
  const blocked = presentationBlocked(surface);
  const open = openPresentation(surface);
  if (blocked === "unsaved") return { reason: "copilot.deck.unsaved" };
  if (!open || open.id !== deck.id || open.workspace !== deck.workspace) return { reason: "copilot.deck.notOpen" };
  return { revision: open.revision, ...(open.slide ? { slide: open.slide } : {}) };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function PresentationPlan({ deck, onClose }: { deck: OpenDeck; onClose(): void }) {
  const t = useT();
  const [instructions, setInstructions] = useState("");
  const [sources, setSources] = useState<string[]>([]);
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState<"planning" | "making">();
  const [error, setError] = useState<string>();
  const [made, setMade] = useState<{ count: number; notices: string[] }>();

  async function ask() {
    const regenerating = Boolean(plan);
    setBusy("planning");
    setError(undefined);
    try {
      const next = await callCapability<Plan>(capability("office.presentation.outline"), {
        instructions, ...(sources.length ? { sources } : {}), ...(plan ? { outline: { title: plan.title, slides: plan.slides } } : {}),
      });
      if (regenerating) void recordImplicitFeedbackSignal(deck.id, "regenerated", "generated_slide");
      setPlan(next);
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }
  async function approve() {
    if (!plan) return;
    const now = revisionNow(deck);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("making");
    setError(undefined);
    try {
      const answer = await callCapability<{ slides: unknown[]; notices?: string[] }>(capability("office.presentation.generate"), {
        outline: { title: plan.title, slides: plan.slides.map((step) => ({ title: step.title, points: step.points.filter((point) => point.trim()) })) },
        ...(instructions.trim() ? { instructions } : {}), ...(sources.length ? { sources } : {}), id: deck.id, expectedRevision: now.revision,
      });
      void recordImplicitFeedbackSignal(deck.id, "inserted", "generated_slide");
      setMade({ count: answer.slides.length, notices: [...plan.notices ?? [], ...answer.notices ?? []] });
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }
  const change = (index: number, step: Partial<Step>) => setPlan((current) => current && { ...current, slides: current.slides.map((each, at) => at === index ? { ...each, ...step } : each) });
  const move = (index: number, by: number) => setPlan((current) => {
    if (!current || index + by < 0 || index + by >= current.slides.length) return current;
    const slides = [...current.slides];
    [slides[index], slides[index + by]] = [slides[index + by], slides[index]];
    return { ...current, slides };
  });

  if (made) return <section className="cp-plan" aria-label={t("copilot.deck.title")}>
    <h2 className="cp-plan-title">{t("copilot.deck.title")}</h2>
    <p role="status">{t("copilot.deck.made", { count: made.count })}</p>
    {made.notices.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    <AiFeedbackControls outputId={deck.id} outputKind="generated_slide"/>
    <AiFeedbackRequestBar outputId={deck.id} outputKind="generated_slide" featureId="office"/>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  const complete = Boolean(plan?.title.trim() && plan.slides.length && plan.slides.every((step) => step.title.trim()));
  return <section className="cp-plan" aria-label={t("copilot.deck.title")}>
    <h2 className="cp-plan-title">{t("copilot.deck.title")}</h2>
    <label className="cp-plan-field"><span>{t(plan ? "copilot.deck.changes" : "copilot.deck.about")}</span>
      <textarea rows={plan ? 2 : 4} value={instructions} maxLength={4000} disabled={Boolean(busy)} placeholder={t("copilot.deck.aboutExample")} onChange={(event) => setInstructions(event.target.value)}/>
    </label>
    <DocumentSources current={deck.id} selected={sources} onChange={setSources}/>
    {plan && <>
      <label className="cp-plan-field"><span>{t("copilot.deck.planTitle")}</span>
        <input type="text" value={plan.title} disabled={Boolean(busy)} onChange={(event) => setPlan({ ...plan, title: event.target.value })}/>
      </label>
      {plan.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
      <ol className="cp-plan-steps" aria-label={t("copilot.deck.steps")}>
        {plan.slides.map((step, index) => <li key={index}>
          <input type="text" aria-label={t("copilot.deck.stepTitle", { number: index + 1 })} value={step.title} disabled={Boolean(busy)} onChange={(event) => change(index, { title: event.target.value })}/>
          <textarea rows={Math.max(2, step.points.length)} aria-label={t("copilot.deck.stepPoints", { number: index + 1 })} value={step.points.join("\n")} disabled={Boolean(busy)}
            onChange={(event) => change(index, { points: event.target.value.split("\n") })}/>
          <div className="cp-plan-actions">
            <button type="button" className="cp-chip" disabled={Boolean(busy) || index === 0} onClick={() => move(index, -1)}>{t("copilot.deck.moveUp", { number: index + 1 })}</button>
            <button type="button" className="cp-chip" disabled={Boolean(busy) || index === plan.slides.length - 1} onClick={() => move(index, 1)}>{t("copilot.deck.moveDown", { number: index + 1 })}</button>
            <button type="button" className="cp-chip" disabled={Boolean(busy) || plan.slides.length === 1} onClick={() => setPlan({ ...plan, slides: plan.slides.filter((_, at) => at !== index) })}>{t("copilot.deck.deleteStep", { number: index + 1 })}</button>
          </div>
        </li>)}
      </ol>
      <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => setPlan({ ...plan, slides: [...plan.slides, { title: "", points: [] }] })}>{t("copilot.deck.addStep")}</button>
      <AiFeedbackControls outputId={deck.id} outputKind="generated_slide"/>
    </>}
    {plan && !complete && <p className="cp-plan-note">{t("copilot.deck.needsTitles")}</p>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "planning" ? "copilot.deck.planning" : "copilot.deck.making")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !instructions.trim()} onClick={() => void ask()}>{t(plan ? "copilot.deck.update" : "copilot.deck.plan")}</button>
      {plan && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || !complete} onClick={() => void approve()}>{t("copilot.deck.approve")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "making"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
