import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CirclePause } from "@open-workspace/client-core/ui/icons";
import { api, useLoaded } from "./api";
import { StageOutcomesPanel } from "./StageOutcomesPanel";
import "./flows.css";

/*
 * Admin › Apps › Flows (FLW-041): every flow of the organization with its owner, whom it runs as, what it is built
 * from and its last runs, which an administrator pauses with a reason without reading what it touches. The limits and
 * who may make flows are the module's settings, drawn by the console at Admin › Apps › Flows settings.
 */
export default function AdminFlows() {
  const t = useT();
  const locale = useLocale();
  const flows = useLoaded(() => api.adminFlows(), []);
  const [pausing, setPausing] = useState<string>();
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState("");
  const pause = async (id: string) => {
    setProblem("");
    try { await api.pause(id, reason.trim() || undefined); setPausing(undefined); setReason(""); await flows.reload(); } catch (error) { setProblem(errorText(error)); }
  };
  return <section className="fl-admin">
    <h1>{t("flows.admin.title")}</h1>
    <p className="ad-lead">{t("flows.admin.lead")} <a href="#/admin/automation">{t("flows.admin.settings")}</a></p>
    {problem && <p className="ad-error" role="alert">{problem}</p>}
    {flows.error ? <p className="ad-error" role="alert">{errorText(flows.error)}</p> : !flows.value ? <LoadingBar label={t("flows.loading")}/>
      : !flows.value.length ? <p className="ad-message">{t("flows.admin.empty")}</p> : <table className="fl-table">
        <thead><tr><th>{t("flows.mine.name")}</th><th>{t("flows.admin.owner")}</th><th>{t("flows.admin.status")}</th><th>{t("flows.admin.builtFrom")}</th><th>{t("flows.admin.lastRuns")}</th><th>{t("flows.admin.actions")}</th></tr></thead>
        <tbody>{flows.value.map((flow) => <tr key={flow.id}>
          <td>{flow.name}<span className="fl-field-hint">{t("flows.admin.steps", { count: String(flow.steps) })}</span></td>
          <td><PersonChip id={flow.owner.id} name={flow.owner.name} size={22}/>{flow.enabledBy && flow.enabledBy.id !== flow.owner.id && <span className="fl-field-hint">{t("flows.run.as", { name: flow.enabledBy.name })}</span>}</td>
          <td>{flow.enabled ? <span className="fl-badge done">{t("flows.editor.on")}</span> : flow.paused ? <span className="fl-badge failed" title={flow.paused.reason}>{t("flows.admin.paused")}</span> : <span className="fl-badge">{t("flows.editor.off")}</span>}
            {flow.paused && <span className="fl-field-hint">{flow.paused.reason}</span>}</td>
          <td>{[flow.starter, ...flow.functions].filter(Boolean).join(", ")}</td>
          <td>{flow.lastRuns.map((run) => <span key={run.id} className={`fl-badge ${run.state}`} title={formatWhen(run.at, locale)}>{t(`flows.state.${run.state}`)}</span>)}</td>
          <td>{flow.enabled && (pausing === flow.id
            ? <form className="fl-pause" onSubmit={(event) => { event.preventDefault(); void pause(flow.id); }}>
              <input aria-label={t("flows.admin.reason")} placeholder={t("flows.admin.reason")} value={reason} onChange={(event) => setReason(event.target.value)}/>
              <button type="submit" className="fl-button primary">{t("flows.admin.pause")}</button>
              <button type="button" className="fl-button" onClick={() => setPausing(undefined)}>{t("flows.cancel")}</button>
            </form>
            : <button type="button" className="fl-button" aria-label={t("flows.admin.pauseFlow", { name: flow.name })} onClick={() => setPausing(flow.id)}><CirclePause size={16}/>{t("flows.admin.pause")}</button>)}</td>
        </tr>)}</tbody>
      </table>}
    <StageOutcomesPanel />
  </section>;
}
