import { useCallback, useEffect, useState } from "react";
import { ReadOnlyAnswer } from "./Answer";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { DailyBriefingView } from "@open-workspace/core/outside-connections";
import { capability } from "./availability";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function BriefingPanel() {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const [briefing, setBriefing] = useState<DailyBriefingView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const loadExisting = useCallback(async () => {
    if (!modelsConfigured) return;
    try {
      const res = await callCapability<{ briefings: DailyBriefingView[] }>(capability("copilot.briefing.list"), { limit: 5 });
      if (res.briefings[0]) setBriefing(res.briefings[0]);
    } catch { /* ignore initial load errors */ }
  }, [modelsConfigured]);

  useEffect(() => {
    if (!modelsConfigured) return;
    void loadExisting();
  }, [loadExisting, modelsConfigured]);

  if (!modelsConfigured) {
    return <section className="cp-bp-panel" aria-label={t("copilot.bp29.briefing.title")} data-testid="briefing-no-model">
      <p className="cp-note" role="status">{t("copilot.bp29.common.modelUnavailable")}</p>
    </section>;
  }

  async function compile(refresh: boolean) {
    const previousId = refresh ? briefing?.id : undefined;
    setBusy(true);
    setError(undefined);
    try {
      const res = await callCapability<{ briefing: DailyBriefingView }>(capability("copilot.briefing.daily"), { refresh });
      if (previousId) void recordImplicitFeedbackSignal(previousId, "regenerated", "proactive_message");
      setBriefing(res.briefing);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(false);
  }

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.briefing.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.briefing.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.briefing.subtitle")}</p>
      </div>
      <button type="button" className="cp-chip cp-plan-approve" disabled={busy} onClick={() => void compile(Boolean(briefing))}>
        {t(busy ? "copilot.bp29.briefing.generating" : briefing ? "copilot.bp29.briefing.refresh" : "copilot.bp29.briefing.generate")}
      </button>
    </header>

    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    {!briefing
      ? <p className="cp-note">{t("copilot.bp29.briefing.empty")}</p>
      : <article className="cp-bp-card" aria-label={t("copilot.bp29.briefing.card")}>
        <div className="cp-bp-card-head">
          <h3>{t("copilot.bp29.briefing.forDay", { day: briefing.day })}</h3>
          <span className="cp-bp-badge">{t(briefing.spoken ? "copilot.bp29.briefing.spokenReady" : "copilot.bp29.briefing.textOnly")}</span>
        </div>
        <ReadOnlyAnswer text={briefing.summary}/>

        {briefing.spoken && briefing.audio && briefing.audioMediaType
          ? <div className="cp-bp-audio">
            <audio controls src={`data:${briefing.audioMediaType};base64,${briefing.audio}`}/>
          </div>
          : <p className="cp-note" role="status">
            {t("copilot.bp29.briefing.speechUnavailable", { reason: briefing.speechUnavailableReason || t("copilot.bp29.common.modelUnavailable") })}
          </p>}

        <div className="cp-bp-section">
          <h4>{t("copilot.bp29.briefing.script")}</h4>
          <div className="cp-bp-answer"><ReadOnlyAnswer text={briefing.script}/></div>
        </div>

        {briefing.highlights.length > 0 && <div className="cp-bp-section">
          <h4>{t("copilot.bp29.briefing.highlights")}</h4>
          <ul className="cp-bp-citations">
            {briefing.highlights.map((item, idx) => <li key={`${item.app}-${idx}`}>
              <span className="cp-bp-badge">{item.app}</span> <strong>{item.title}</strong> — {item.detail}
            </li>)}
          </ul>
        </div>}
        <AiFeedbackControls outputId={briefing.id} outputKind="proactive_message"/>
        <AiFeedbackRequestBar outputId={briefing.id} outputKind="proactive_message" featureId="copilot"/>
      </article>}
  </section>;
}
