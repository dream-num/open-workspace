import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { capability } from "./availability";
import type { OpenDeck } from "./PresentationPlan";

/*
 * Per-slide narration scripts and audio (BP19; GEN-008; docs/ui/copilot.md): reads each slide's speaker notes or
 * writes a narration script from the slide where notes are missing, synthesizes speech for each slide, and lets the
 * person preview and play every slide's narration in the panel.
 */

interface NarratedSlide {
  slideId: string;
  number: number;
  title: string;
  source: "notes" | "generated";
  script: string;
  characters: number;
  mediaType?: string;
  audio?: string;
  bytes?: number;
}
interface NarrationAnswer {
  presentation: { id: string; name: string; revision: number; totalSlides: number };
  slides: NarratedSlide[];
  notices?: string[];
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function audioUrlOf(base64: string, mediaType: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mediaType }));
}

export function SlideNarration({ deck, onClose }: { deck: OpenDeck; onClose(): void }) {
  const t = useT();
  const [result, setResult] = useState<NarrationAnswer>();
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const slide of result?.slides ?? []) {
      if (slide.audio) next[slide.slideId] = audioUrlOf(slide.audio, slide.mediaType || "audio/wav");
    }
    setUrls(next);
    return () => {
      for (const url of Object.values(next)) URL.revokeObjectURL(url);
    };
  }, [result]);

  async function narrate() {
    setBusy(true);
    setError(undefined);
    try {
      const answer = await callCapability<NarrationAnswer>(capability("office.slide.narrate"), { id: deck.id });
      setResult(answer);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="cp-plan" aria-label={t("copilot.slideNarration.title")}>
    <h2 className="cp-plan-title">{t("copilot.slideNarration.title")}</h2>
    <p className="cp-plan-note">{t("copilot.slideNarration.intro")}</p>
    {busy && <p role="status">{t("copilot.slideNarration.generating")}</p>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {result && <div className="cp-narration-results" aria-label={t("copilot.slideNarration.list")}>
      <ol className="cp-narration-list">
        {result.slides.map((slide) => <li key={slide.slideId} className="cp-spoken-card" data-slide-source={slide.source}>
          <div className="cp-narration-head">
            <strong>{t("copilot.slideNarration.slideHeading", { number: slide.number, title: slide.title })}</strong>
            <span className="cp-narration-badge">{t(slide.source === "notes" ? "copilot.slideNarration.fromNotes" : "copilot.slideNarration.fromSlide")}</span>
          </div>
          <p className="cp-narration-script">{slide.script}</p>
          {urls[slide.slideId] && <audio className="cp-spoken-player" controls src={urls[slide.slideId]} aria-label={t("copilot.slideNarration.playSlide", { number: slide.number })}/>}
        </li>)}
      </ol>
      {result.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </div>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip cp-plan-approve" disabled={busy} onClick={() => void narrate()}>
        {t(result ? "copilot.slideNarration.again" : "copilot.slideNarration.generate")}
      </button>
      <button type="button" className="cp-chip" disabled={busy} onClick={onClose}>{t("copilot.deck.close")}</button>
    </div>
  </section>;
}
