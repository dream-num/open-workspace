import { useEffect, useRef, useState } from "react";
import type { SchedulingAnswer, SchedulingInput } from "@open-workspace/calendar-contracts/scheduling";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";

type Suggestion = Extract<SchedulingAnswer, { state: "suggested" }>;

export function SchedulingSuggestion({ input, apply }: { input: SchedulingInput; apply(suggestion: Suggestion): void }) {
  const t = useT(), locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SchedulingAnswer>();
  const [error, setError] = useState<string>();
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function ask() {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const answer = await callCapability<SchedulingAnswer>("calendar.scheduling.suggest", input);
      if (active.current) setResult(answer);
    } catch (problem) {
      if (active.current) setError(problem instanceof Error ? problem.message : String(problem));
    } finally { if (active.current) setBusy(false); }
  }
  const format = new Intl.DateTimeFormat(locale, { timeZone: input.timeZone, hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return <div className="cal-suggestion">
    <button type="button" className="cal-text-button" onClick={() => void ask()} disabled={busy}>{t("calendar.suggestTime")}</button>
    <div role="status" aria-live="polite">
      {busy && t("calendar.checkingTime")}
      {error}
      {result?.state === "suggested" && <>
        {t("calendar.suggestedTime", { start: format.format(new Date(result.start)), end: format.format(new Date(result.end)) })}
        <button type="button" className="cal-text-button" onClick={() => apply(result)}>{t("calendar.useTime")}</button>
      </>}
      {result?.state === "unavailable" && t("calendar.noAvailability")}
      {result?.state === "noCommonTime" && t("calendar.noJointOpening")}
    </div>
  </div>;
}
