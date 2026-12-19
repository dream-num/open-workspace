import { useEffect, useState, type FormEvent } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { resetLicenseCache } from "./license";
import { parseLicenseUpload } from "./license-file";
import "./admin-doc-mgmt.css";

interface Nodes { mode: "one" | "several" | "refused"; nodesLimit: number | null; nodesStatus: string }
interface Machine { id: string; name: string; reachable: boolean; heartbeatAt?: string; partialRoles?: string[]; running?: Nodes & { licenseStatus: "valid" | "expired" | "not_configured"; source: "host" | "admin" | "development" | "rejected"; revision: number } }
interface LicenseStatus { revision: number; machines: Machine[] }
export default function AdminCollaboration() {
  const t = useT();
  const [license, setLicense] = useState<LicenseStatus>();
  const [licenseError, setLicenseError] = useState("");
  const [savedMessage, setSavedMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const nodes = license?.machines[0]?.running;
  async function refresh() {
    const current = await callCapability<LicenseStatus>("exchange.license.status");
    setLicense(current);
  }
  useEffect(() => { void refresh().catch(failure => setLicenseError(errorText(failure))); }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = (form.elements.namedItem("license") as HTMLInputElement).files?.[0];
    if (!file || !license) return;
    setBusy(true); setSavedMessage(""); setLicenseError("");
    try {
      if (file.size > 256 * 1024) throw new Error(t("office.admin.license.fileError"));
      let pair;
      try { pair = await parseLicenseUpload(new Uint8Array(await file.arrayBuffer())); } catch { throw new Error(t("office.admin.license.fileError")); }
      const result = await callCapability<{ revision: number; nodesLimit: number | null; applied?: boolean; restartRequired?: boolean }>(
        "exchange.license.configure",
        { license: pair.license, licenseKey: pair.licenseKey, expectedVersion: license.revision },
      );
      resetLicenseCache();
      if (result.applied && !result.restartRequired) setSavedMessage(t("office.admin.license.savedLive"));
      else if (result.applied && result.restartRequired) setSavedMessage(t("office.admin.license.savedRestartBus"));
      else setSavedMessage(t("office.admin.license.saved"));
      await refresh();
    } catch (failure) {
      if (failure instanceof CapabilityRefusal && failure.code === "invalid_input") setLicenseError(t("office.admin.license.invalid"));
      else if (failure instanceof CapabilityRefusal && failure.code === "precondition_failed") setLicenseError(t("office.admin.license.single"));
      else setLicenseError(errorText(failure));
    }
    finally { form.reset(); setBusy(false); }
  }
  const modeLabel = (node: Nodes) => node.mode === "refused" && node.nodesLimit !== 1 ? t("office.admin.license.sdkRefused") : t(`office.admin.collaboration.${node.mode}`);
  const state = nodes && modeLabel(nodes);
  const limit = !nodes ? "" : nodes.nodesLimit === null ? t("office.admin.collaboration.noLimit") : t("office.admin.collaboration.limit", { count: nodes.nodesLimit });
  return <>
    <h1>{t("office.admin.title")}</h1>
    <p className="ad-lead">{t("office.admin.lead")}</p>
    {!license && !licenseError && <LoadingBar label={t("office.admin.loading")}/>}
    {nodes && <section className="ad-setting" aria-labelledby="office-admin-collaboration">
      <div className="ad-setting-head">
        <h3 id="office-admin-collaboration">{t("office.admin.collaboration.title")}</h3>
        <p>{t("office.admin.collaboration.hint")}</p>
      </div>
      <div className="ad-setting-body">
        <div className="ad-value"><span className={`ad-status${nodes.mode === "refused" ? " refused" : nodes.mode === "one" ? " not_loaded" : ""}`}>{state}</span></div>
        <p className="ad-hint">{nodes.mode === "refused" && nodes.nodesLimit !== 1 ? t("office.admin.license.sdkHint") : t(`office.admin.collaboration.${nodes.mode}Hint`)}</p>
        <p className="ad-hint">{limit}</p>
        {nodes.mode === "several" && nodes.nodesStatus !== "normal" && <p className="ad-error" role="alert">{t("office.admin.collaboration.beyond", { status: nodes.nodesStatus })}</p>}
      </div>
    </section>}
    <section className="ad-setting" aria-labelledby="office-license">
      <div className="ad-setting-head"><h3 id="office-license">{t("office.admin.license.title")}</h3><p>{t("office.admin.license.hint")}</p></div>
      <div className="ad-setting-body">
        {licenseError && <p className="ad-error" role="alert">{licenseError}</p>}
        {savedMessage && <p className="ad-message" role="status">{savedMessage}</p>}
        {license && <>
          <form className="ad-setting-body" onSubmit={submit}>
            <label className="odm-file-field"><span>{t("office.admin.license.file")}</span><input type="file" name="license" accept="application/json,.json,application/zip,.zip" required disabled={busy}/></label>
            <div><button type="submit" className="ad-button primary" disabled={busy}>{t("office.admin.license.save")}</button></div>
          </form>
          <h4>{t("office.admin.license.machines")}</h4>
          <p className="ad-hint">{t("office.admin.license.reports")}</p>
          <div className="ad-scroll"><table className="ad-table" aria-label={t("office.admin.license.machines")}><thead><tr><th>{t("office.admin.license.machine")}</th><th>{t("office.admin.license.standing")}</th></tr></thead><tbody>{license.machines.map(machine => {
            const current = machine.running;
            return <tr key={machine.id}><td>{machine.name}</td><td>
              {current ? <>
                <div className="ad-value odm-status-row"><span className={`ad-status${current.mode === "refused" ? " refused" : current.mode === "one" ? " not_loaded" : ""}`}>{modeLabel(current)}</span><span>{t(`office.admin.license.${current.source}`)}</span></div>
                <div>{current.nodesLimit === null ? t("office.admin.collaboration.noLimit") : t("office.admin.collaboration.limit", { count: current.nodesLimit })}</div>
                {machine.partialRoles && <p className="ad-hint">{t(machine.partialRoles.length ? "office.admin.license.splitRoles" : "office.admin.license.splitUnknown", { roles: machine.partialRoles.join(", ") })}</p>}
                {current.licenseStatus !== "valid" && <p className="ad-error">{t(`office.admin.license.${current.licenseStatus}`)}</p>}
                {current.nodesStatus !== "normal" && <p className="ad-error">{t("office.admin.collaboration.beyond", { status: current.nodesStatus })}</p>}
                {current.source !== "host" && (license.revision > current.revision || (current.mode === "refused" && current.nodesLimit !== 1)) && <p>{t("office.admin.license.restart")}</p>}
              </> : <div>{t(machine.reachable ? "office.admin.license.unknown" : "office.admin.license.offline")}</div>}
            </td></tr>;
          })}</tbody></table></div>
        </>}
        <div className="odm-refresh-row"><button type="button" className="ad-button" disabled={busy} onClick={() => { setLicenseError(""); void refresh().catch(failure => setLicenseError(errorText(failure))); }}>{t("office.admin.license.refresh")}</button></div>
      </div>
    </section>
  </>;
}
