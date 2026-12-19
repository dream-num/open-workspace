import { useCallback, useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { RelaySettings } from "./call-relays";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import "./regions.css";

/*
 * Apps › Calls (R8; RTC-005, RTC-049, RTC-050): how calls are set up, as Google's console has a page of settings for
 * Google Meet. The RTC module has no page of its own, so its page is here, as the region module's are. It shows the
 * provider calls are bound to with what it declares, and the deployment's checks (`rtc.deployment.check`), each
 * named, with a line under its name that says what it looks at, as the operations view's checks have, and whether it
 * only changes what people get or stops work. A check a newer server adds shows its id until it is named here. The module's settings, the deployment's shown as they
 * are and the organization's with their own Change, are drawn by the console under this page.
 */

interface Provider { id: string; name: string; protocols: { signaling: string; media: number }; media: string[]; interoperation: string[] }
interface Check { id: string; state: "ok" | "degraded" | "failed"; affects: "display" | "business"; message: string }
interface Report {
  provider: Provider; checks: Check[];
  node?: { engine: { name: string; version: string }; protocol: number; rooms: number; consumers: number; capacity: { workers: number; consumersPerWorker: number } };
}

/** A check's name, and under it what it looks at; a check this page does not know yet shows its id. */
function CheckName({ id }: { id: string }) {
  const help = translateText(`admin.calls.checkHelp.${id}`, "");
  return <><span className="ad-check-name">{translateText(`admin.calls.check.${id}`, id)}</span>{help && <p className="ad-hint">{help}</p>}</>;
}

/** Apps › Calls. */
export default function Calls() {
  const t = useT();
  const deployment = useSession()?.principal?.scopes.includes("admin");
  const [report, setReport] = useState<Report>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setBusy(true);
    return capability<Report>("rtc.deployment.check")
      .then((answer) => { setReport(answer); setFailure(""); }, (error: unknown) => setFailure(errorText(error)))
      .finally(() => setBusy(false));
  }, []);
  useEffect(() => void load(), [load]);

  return <>
    <h1>{t("admin.calls.title")}</h1>
    <p className="ad-lead">{t("admin.calls.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!report && !failure && <LoadingBar label={t("admin.loading")}/>}
    {deployment && <RelaySettings onSaved={() => void load()}/>}
    {report && <>
      <section className="ad-section" aria-labelledby="calls-provider">
        <h2 id="calls-provider">{t("admin.calls.provider")}</h2>
        <table className="ad-table rg-facts" aria-labelledby="calls-provider">
          <tbody>
            <tr><th scope="row">{t("admin.calls.engine")}</th><td>{report.provider.name} <code className="ad-code">{report.provider.id}</code></td></tr>
            <tr><th scope="row">{t("admin.calls.protocols")}</th><td><code className="ad-code">{report.provider.protocols.signaling}</code> · {t("admin.calls.mediaProtocol", { version: report.provider.protocols.media })}</td></tr>
            <tr><th scope="row">{t("admin.calls.answers")}</th><td>{report.node
              ? t("admin.calls.node", { engine: `${report.node.engine.name} ${report.node.engine.version}`, rooms: report.node.rooms, workers: report.node.capacity.workers })
              : t("admin.calls.noNode")}</td></tr>
            <tr><th scope="row">{t("admin.calls.interoperation")}</th><td>{report.provider.interoperation.length ? report.provider.interoperation.join(", ") : t("admin.calls.noInteroperation")}</td></tr>
          </tbody>
        </table>
      </section>

      <section className="ad-section" aria-labelledby="calls-checks">
        <h2 id="calls-checks">{t("admin.calls.checks")}</h2>
        <div className="ad-scroll"><table className="ad-table ad-records" aria-labelledby="calls-checks">
          <thead><tr><th>{t("admin.operations.check")}</th><th>{t("admin.operations.state")}</th><th>{t("admin.operations.affects")}</th><th>{t("admin.operations.says")}</th></tr></thead>
          <tbody>{report.checks.map((check) => <tr key={check.id}>
            <td><CheckName id={check.id}/></td>
            <td data-label={t("admin.operations.state")}><span className={`ad-status rg-${check.state}`}>{t(`admin.operations.state.${check.state}`)}</span></td>
            <td data-label={t("admin.operations.affects")}>{t(`admin.operations.affects.${check.affects}`)}</td>
            <td data-label={t("admin.operations.says")}>{check.message}</td>
          </tr>)}</tbody>
        </table></div>
        <p><button type="button" className="ad-button" disabled={busy} onClick={() => void load()}>{t("admin.calls.again")}</button></p>
      </section>
    </>}
  </>;
}
