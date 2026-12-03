import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { KnowledgeSearchBackend } from "@open-workspace/core/knowledge";

export default function SearchBackend({ deployment, revision }: { deployment: boolean; revision?: string }) {
  const t = useT();
  const [state, setState] = useState<KnowledgeSearchBackend>();
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => callCapability<KnowledgeSearchBackend>("knowledge.searchbackend.status").then(setState, reason => setError(errorText(reason)));
  useEffect(() => { setResult(""); void load(); }, [revision]);
  async function test() {
    setBusy(true); setError(""); setResult("");
    try {
      const outcome = await callCapability<{ state: string }>("knowledge.searchbackend.test");
      setResult(outcome.state);
      await load();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <section className="ad-setting" aria-label={t("admin.searchBackend.title")}><div className="ad-setting-head"><h3>{t("admin.searchBackend.title")}</h3>
    {state && <p>{t(!state.enabled ? "admin.searchBackend.local" : !state.configured ? "admin.searchBackend.missing" : state.current ? "admin.searchBackend.current" : "admin.searchBackend.sync")}</p>}</div>
    <div className="ad-setting-body"><div className="ad-actions"><button type="button" className="ad-button" disabled={busy} onClick={() => { setResult(""); void load(); }}>{t("admin.searchBackend.refresh")}</button>
    {deployment && <button type="button" className="ad-button" disabled={busy} onClick={() => void test()}>{t("admin.searchBackend.test")}</button>}</div>
    {result && <p role="status">{t(`admin.searchBackend.result.${result}`)}</p>}
    {error && <p role="alert">{error}</p>}</div>
  </section>;
}
