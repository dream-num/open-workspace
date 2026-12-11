import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { KnowledgeSearchBackend } from "@open-workspace/core/knowledge";

export default function SearchBackend({ deployment, revision }: { deployment: boolean; revision?: string }) {
  const t = useT();
  const [state, setState] = useState<KnowledgeSearchBackend>();
  const [result, setResult] = useState("");
  const [ocr, setOcr] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => callCapability<KnowledgeSearchBackend>("knowledge.searchbackend.status").then(setState, reason => setError(errorText(reason)));
  useEffect(() => { setResult(""); setOcr(""); void load(); }, [revision]);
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
  return <><section className="ad-setting" aria-label={t("admin.searchBackend.title")}><div className="ad-setting-head"><h3>{t("admin.searchBackend.title")}</h3>
    {state?.enabled && <p>{t(!state.configured ? "admin.searchBackend.missing" : state.current ? "admin.searchBackend.current" : "admin.searchBackend.sync")}</p>}
    {state?.local && <p aria-live="polite">{t(`admin.searchBackend.${state.local.state}`)} {t("admin.searchBackend.statistics", {
      docs: state.local.docs, lag: state.local.lag, bytes: state.local.diskBytes,
    })}</p>}</div>
    <div className="ad-setting-body"><div className="ad-actions"><button type="button" className="ad-button" disabled={busy} onClick={() => { setResult(""); void load(); }}>{t("admin.searchBackend.refresh")}</button>
    {state?.local && state.local.state !== "fallback_database" && <button type="button" className="ad-button" disabled={busy || state.local.state === "catching_up"} onClick={() => void rebuild()}>{t("admin.searchBackend.rebuild")}</button>}
    {deployment && <button type="button" className="ad-button" disabled={busy} onClick={() => void test()}>{t("admin.searchBackend.test")}</button>}</div>
    {result && <p role="status">{t(`admin.searchBackend.result.${result}`)}</p>}
    {error && <p role="alert">{error}</p>}</div>
  </section>{deployment && <section className="ad-setting" aria-label={t("admin.ocr.title")}><div className="ad-setting-head"><h3>{t("admin.ocr.title")}</h3></div>
    <div className="ad-setting-body"><div className="ad-actions"><button type="button" className="ad-button" disabled={busy} onClick={() => void testOcr()}>{t("admin.ocr.test")}</button></div>
      {ocr && <p role="status">{t(ocr === "ready" ? "admin.ocr.ready" : ocr === "not_configured" ? "admin.ocr.missing" : "admin.ocr.failed")}</p>}</div></section>}</>;
}
