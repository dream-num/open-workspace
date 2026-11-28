import { useEffect, useState } from "react";
import { firstDaySampleCapabilities as samples, type FirstDaySamples } from "@open-workspace/core/setup";
import { appById } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";

export default function SampleFiles({ servicesOff }: { servicesOff?: readonly string[] }) {
  if (servicesOff?.some(id => id === "drive" || id === "office") || !appById("doc") || !appById("sheet")) return null;
  return <PersonalSamples/>;
}

function PersonalSamples() {
  const t = useT();
  const [view, setView] = useState<FirstDaySamples>();
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    // A separately installed web bundle may include Office while the server omits it.
    async function load() {
      const modules = await callCapability<{ id: string; state: string }[]>("workspace.module.list");
      if (!modules.some(module => module.id === "office" && module.state === "running")) return;
      if (current) {
        const result = await callCapability<FirstDaySamples>(samples.get.id, {});
        if (current) setView(result);
        if (current && result.state === "active" && result.checklist && !result.checklistUpdates) {
          const refreshed = await callCapability<FirstDaySamples>(samples.ensure.id, {});
          if (current) setView(previous => previous?.state === "withdrawn" ? previous : refreshed);
        }
      }
    }
    load().catch(failure => {
      if (failure instanceof CapabilityRefusal && ["not_found", "not_enabled", "unsupported"].includes(failure.code)) return;
      if (current) setError("drive.setup.sampleReadError");
    });
    return () => { current = false; };
  }, [attempt]);
  async function change(action: "ensure" | "remove") {
    setBusy(true);
    setError("");
    try {
      setView(await callCapability<FirstDaySamples>(samples[action].id, {}));
      if (action === "remove") setRemoved(true);
    } catch {
      setError(action === "remove" ? "drive.setup.sampleRemoveError" : "drive.setup.sampleCreateError");
    } finally {
      setBusy(false);
    }
  }
  if (view?.state === "withdrawn") return removed ? <p role="status">{t("drive.setup.samplesRemoved")}</p> : null;
  if (!view && !error) return null;
  return <section aria-label={t("drive.setup.samples")}>
    <h2>{t("drive.setup.samples")}</h2>
    {view?.checklistUpdates && <p>{t(view.checklistUpdates === "snapshot" ? "drive.setup.sampleSnapshot" : "drive.setup.samplePaused")}
      {view.setupAvailable && <> <a href="#/admin">{t("drive.setup.sampleAdminSteps")}</a></>}</p>}
    {error && <p role="alert" className="setup-error">{t(error)}</p>}
    <div className="setup-actions">
      {!view && <button onClick={() => { setError(""); setAttempt(value => value + 1); }}>{t("workspace.tryAgain")}</button>}
      {view?.state === "new" && <button type="button" disabled={busy} onClick={() => void change("ensure")}>{t(busy ? "drive.setup.samplesCreating" : "drive.setup.samplesCreate")}</button>}
      {view?.guide && <a href={`#/file/${encodeURIComponent(view.guide)}`}>{t("drive.setup.sampleGuide")}</a>}
      {view?.checklist && <a href={`#/file/${encodeURIComponent(view.checklist)}`}>{t("drive.setup.sampleChecklist")}</a>}
      {view?.state === "active" && <button type="button" disabled={busy} onClick={() => void change("remove")}>{t("drive.setup.samplesRemove")}</button>}
    </div>
  </section>;
}
