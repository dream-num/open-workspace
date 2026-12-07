import { useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { capability, useOffered } from "./availability";

interface OutlineStep {
  title: string;
  points: string[];
}

interface DeckOutline {
  title: string;
  slides: OutlineStep[];
}

interface DeckCreateResult {
  applied: boolean;
  outline: DeckOutline;
  file?: { id: string; name: string; kind: string };
  slides?: unknown[];
  notices?: string[];
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DeckCreator() {
  const t = useT();
  const offered = useOffered(capability("copilot.deck.create"));
  const [instructions, setInstructions] = useState("");
  const [name, setName] = useState("");
  const [outline, setOutline] = useState<DeckOutline>();
  const [created, setCreated] = useState<DeckCreateResult>();
  const [busy, setBusy] = useState<"plan" | "apply">();
  const [error, setError] = useState<string>();

  async function planOutline() {
    if (!instructions.trim()) return;
    setBusy("plan");
    setError(undefined);
    setCreated(undefined);
    try {
      const res = await callCapability<DeckCreateResult>(capability("copilot.deck.create"), {
        instructions: instructions.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(outline ? { outline } : {}),
        apply: false,
      });
      setOutline(res.outline);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function applyDeck() {
    if (!instructions.trim() || !outline) return;
    setBusy("apply");
    setError(undefined);
    try {
      const res = await callCapability<DeckCreateResult>(capability("copilot.deck.create"), {
        instructions: instructions.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        outline,
        apply: true,
      });
      setCreated(res);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  const updateSlideTitle = (index: number, title: string) => {
    setOutline((current) => current && {
      ...current,
      slides: current.slides.map((slide, at) => at === index ? { ...slide, title } : slide),
    });
  };

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.decks.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.decks.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.decks.subtitle")}</p>
      </div>
    </header>

    {typeof offered === "string" && <p className="cp-unavailable" role="status">{offered || t("copilot.bp29.common.modelUnavailable")}</p>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    <div className="cp-bp-card">
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.decks.name")}</span>
        <input type="text" value={name} disabled={Boolean(busy) || offered !== true} placeholder={t("copilot.bp29.decks.namePlaceholder")} onChange={(e) => setName(e.target.value)}/>
      </label>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.decks.instructions")}</span>
        <textarea rows={3} value={instructions} disabled={Boolean(busy) || offered !== true} placeholder={t("copilot.bp29.decks.instructionsPlaceholder")} onChange={(e) => setInstructions(e.target.value)}/>
      </label>
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip" disabled={Boolean(busy) || offered !== true || !instructions.trim()} onClick={() => void planOutline()}>
          {t(busy === "plan" ? "copilot.deck.planning" : "copilot.bp29.decks.plan")}
        </button>
        {outline && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || offered !== true} onClick={() => void applyDeck()}>
          {t(busy === "apply" ? "copilot.deck.making" : "copilot.bp29.decks.create")}
        </button>}
      </div>
    </div>

    {outline && <div className="cp-bp-card" aria-label={t("copilot.bp29.decks.outline")}>
      <label className="cp-plan-field">
        <span>{t("copilot.deck.planTitle")}</span>
        <input type="text" value={outline.title} disabled={Boolean(busy)} onChange={(e) => setOutline({ ...outline, title: e.target.value })}/>
      </label>
      <ol className="cp-plan-steps">
        {outline.slides.map((slide, idx) => <li key={idx}>
          <input type="text" aria-label={t("copilot.deck.stepTitle", { number: idx + 1 })} value={slide.title} disabled={Boolean(busy)} onChange={(e) => updateSlideTitle(idx, e.target.value)}/>
          {slide.points.length > 0 && <p className="cp-note">{slide.points.join(" · ")}</p>}
        </li>)}
      </ol>
    </div>}

    {created?.applied && created.file && <div className="cp-bp-card" role="status">
      <p>{t("copilot.bp29.decks.created", { name: created.file.name, count: created.slides?.length ?? outline?.slides.length ?? 0 })}</p>
      <a className="cp-link" href={`#/d/${created.file.id}`}>{t("copilot.bp29.decks.openDeck")}</a>
      <AiFeedbackControls outputId={created.file.id} outputKind="generated_slide"/>
      <AiFeedbackRequestBar outputId={created.file.id} outputKind="generated_slide" featureId="office"/>
    </div>}
  </section>;
}
