import { useEffect, useState } from "react";
import { firstDaySampleCapabilities as samples, type FirstDaySamples } from "@open-workspace/core/setup";
import { callCapability, CapabilityRefusal } from "../capabilities";
import { useT } from "../i18n";

export function SampleFiles() {
  const t = useT();
  const [view, setView] = useState<FirstDaySamples>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    callCapability<FirstDaySamples>(samples.get.id, {}).then(result => {
      if (current) setView(result);
    }, failure => {
      if (failure instanceof CapabilityRefusal && ["not_found", "not_enabled", "unsupported"].includes(failure.code)) return;
      if (current) setError("workspace.setup.sampleReadError");
    });
    return () => { current = false; };
  }, [attempt]);
  async function create() {
    setBusy(true);
    setError("");
    try {
      setView(await callCapability<FirstDaySamples>(samples.ensure.id, {}));
    } catch {
      setError("workspace.setup.sampleCreateError");
    } finally {
      setBusy(false);
    }
  }
  if (view?.state === "withdrawn" || (!view && !error) || (view?.state === "active" && !view.guide && !view.checklist)) return null;
  return <section aria-label={t("workspace.setup.samples")}>
    <h2>{t("workspace.setup.samples")}</h2>
    {error && <p role="alert" className="setup-error">{t(error)}</p>}
    <div className="setup-actions">
      {!view && <button onClick={() => { setError(""); setAttempt(value => value + 1); }}>{t("workspace.tryAgain")}</button>}
      {view?.state === "new" && <button type="button" disabled={busy} onClick={() => void create()}>{t(busy ? "workspace.setup.samplesCreating" : "workspace.setup.samplesCreate")}</button>}
      {view?.guide && <a href={`#/file/${encodeURIComponent(view.guide)}`}>{t("workspace.setup.sampleGuide")}</a>}
      {view?.checklist && <a href={`#/file/${encodeURIComponent(view.checklist)}`}>{t("workspace.setup.sampleChecklist")}</a>}
    </div>
  </section>;
}
