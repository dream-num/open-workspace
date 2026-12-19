import { useEffect, useState, type ReactNode } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import type { KnowledgeSearchBackend } from "@open-workspace/core/knowledge";

const reference = [
  { name: "Tiny", overall: 0.735, screen: 0.712, ms: 200 },
  { name: "Small", overall: 0.813, screen: 0.797, ms: 590 },
  { name: "Medium", overall: 0.832, screen: 0.825, ms: 1400 },
];

function OcrReference() {
  const t = useT(), locale = useLocale();
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const time = new Intl.NumberFormat(locale);
  return <div className="ad-setting">
    <div className="ad-setting-head"><h3>{t("admin.ocr.reference")}</h3><p>{t("admin.ocr.benchmark")}</p></div>
    <div className="ad-setting-body">
      <table className="ad-table">
        <thead><tr><th>{t("admin.ocr.model")}</th><th>{t("admin.ocr.overall")}</th><th>{t("admin.ocr.screen")}</th><th>{t("admin.ocr.time")}</th></tr></thead>
        <tbody>{reference.map(({ name, overall, screen, ms }) =>
          <tr key={name}><th scope="row">{name}</th><td>{percent.format(overall)}</td><td>{percent.format(screen)}</td><td>{time.format(ms)}</td></tr>)}</tbody>
      </table>
    </div>
  </div>;
}

export default function SearchBackend({ deployment, mode, children }: {
  deployment: boolean; mode: "off" | "remote" | "local"; children: ReactNode;
}) {
  const t = useT();
  const [state, setState] = useState<KnowledgeSearchBackend>();
  const [result, setResult] = useState("");
  const [ocr, setOcr] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => callCapability<KnowledgeSearchBackend>("knowledge.searchbackend.status").then(setState, reason => setError(errorText(reason)));
  useEffect(() => { void load(); }, []);
  async function rebuild() {
    setBusy(true); setError(""); setResult("");
    try {
      await callCapability("knowledge.search.rebuild");
      await load();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function test() {
    setBusy(true); setError(""); setResult("");
    try {
      const outcome = await callCapability<{ state: string }>("knowledge.searchbackend.test");
      setResult(outcome.state);
      await load();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function testOcr() {
    setBusy(true); setError(""); setOcr("");
    try { setOcr((await callCapability<{ state: string }>("knowledge.ocr.test")).state); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <><div className="ad-settings-group"><section className="ad-setting" aria-label={t("admin.searchBackend.title")}><div className="ad-setting-head"><h3>{t("admin.searchBackend.title")}</h3>
    {!state && !error && <LoadingBar label={t("admin.loading")}/>}
    {state?.enabled && <p>{t(!state.configured ? "admin.searchBackend.missing" : state.current ? "admin.searchBackend.current" : "admin.searchBackend.sync")}</p>}
    {state?.local && <p aria-live="polite">{t(`admin.searchBackend.${state.local.state}`)} {t("admin.searchBackend.statistics", {
      docs: state.local.docs, lag: state.local.lag, bytes: state.local.diskBytes,
    })}</p>}</div>
    <div className="ad-setting-body"><div className="ad-actions"><button type="button" className="ad-button" disabled={busy} onClick={() => { setResult(""); void load(); }}>{t("admin.searchBackend.refresh")}</button>
    {state?.local && state.local.state !== "fallback_database" && <button type="button" className="ad-button" disabled={busy || state.local.state === "catching_up"} onClick={() => void rebuild()}>{t("admin.searchBackend.rebuild")}</button>}
    {deployment && <button type="button" className="ad-button" disabled={busy} onClick={() => void test()}>{t("admin.searchBackend.test")}</button>}</div>
    {result && <p role="status">{t(`admin.searchBackend.result.${result}`)}</p>}
    {error && <p role="alert">{error}</p>}</div>
  </section></div><section className="ad-section" aria-label={t("admin.ocr.title")}>
    <h2>{t("admin.ocr.title")}</h2>
    {children}
    {mode === "local" && <OcrReference/>}
    {deployment && <div className="ad-setting-body">
      <div className="ad-actions"><button type="button" className="ad-button" disabled={busy || mode === "off"} onClick={() => void testOcr()}>{t("admin.ocr.test")}</button></div>
      {ocr && <p role="status">{t(ocr === "ready" ? (mode === "local" ? "admin.ocr.localReady" : "admin.ocr.ready")
        : ocr === "not_configured" ? (mode === "local" ? "admin.ocr.localMissing" : "admin.ocr.missing") : "admin.ocr.failed")}</p>}
    </div>}
  </section></>;
}
