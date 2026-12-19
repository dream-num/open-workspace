import { useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";

interface Profile { urls: string[]; lifetime: number; secretSet: boolean; managed: boolean; versions: { urls: number; lifetime: number; secret: number } }
interface TurnProbeResult {
  url: string;
  scheme: "stun" | "stuns" | "turn" | "turns";
  transport: "udp" | "tcp" | "tls";
  port: number;
  relay: boolean;
  tls443: boolean;
  ok: boolean;
  step?: string;
  latencyMs: number;
  detail: string;
}
interface TurnTestReport {
  configured: boolean;
  secretSet: boolean;
  summary: { total: number; ok: number; failed: number; udpOk: boolean; tcpOk: boolean; tlsOk: boolean; tls443Ok: boolean };
  results: TurnProbeResult[];
}

export function RelaySettings({ onSaved }: { onSaved(): void }) {
  const t = useT();
  const [profile, setProfile] = useState<Profile>();
  const [addresses, setAddresses] = useState(""), [lifetime, setLifetime] = useState(""), [key, setKey] = useState("");
  const [busy, setBusy] = useState(false), [testing, setTesting] = useState(false), [error, setError] = useState(""), [saved, setSaved] = useState(false);
  const [probeReport, setProbeReport] = useState<TurnTestReport>();
  function show(value: Profile) {
    setProfile(value); setAddresses(value.urls.join("\n")); setLifetime(String(value.lifetime)); setKey("");
  }
  useEffect(() => {
    let active = true;
    void callCapability<Profile>("rtc.relay.get").then(value => { if (active) show(value); }, reason => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, []);
  async function save(inherit: boolean) {
    if (!profile || busy) return;
    setBusy(true); setError(""); setSaved(false);
    try {
      const input = inherit ? { inherit: true } : { urls: addresses.split(/\r?\n/).map(line => line.trim()).filter(Boolean), lifetime: Number(lifetime), ...(key && { secret: key }) };
      show(await callCapability<Profile>("rtc.relay.update", { versions: profile.versions, ...input }));
      setSaved(true); setProbeReport(undefined); onSaved();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function testRelays() {
    if (testing || busy) return;
    setTesting(true); setError("");
    try {
      const candidateUrls = addresses.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const savedUrls = profile?.urls ?? [];
      const sameAsSaved = candidateUrls.length === savedUrls.length && candidateUrls.every((entry, idx) => entry === savedUrls[idx]);
      const report = await callCapability<TurnTestReport>("rtc.turn.test", sameAsSaved || !candidateUrls.length ? {} : { urls: candidateUrls });
      setProbeReport(report);
    } catch (reason) { setError(errorText(reason)); }
    finally { setTesting(false); }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); void save(false); };
  return <section className="ad-section" aria-labelledby="calls-relays">
    <h2 id="calls-relays">{t("admin.calls.relays.title")}</h2>
    {!profile && !error && <LoadingBar label={t("admin.loading")}/>}
    {profile && <form className="ad-relay-form" onSubmit={submit}>
      <p className="ad-relay-lead">{t(profile.managed ? "admin.calls.relays.managed" : "admin.calls.relays.host")}</p>
      <div className="ad-relay-grid">
        <div className="ad-relay-group">
          <label className="ad-field">{t("admin.calls.relays.addresses")}<textarea className="ad-input" rows={4} value={addresses}
            onChange={event => { setAddresses(event.target.value); setSaved(false); }}/></label>
          <p className="ad-hint">{t("admin.calls.relays.tls443Hint")}</p>
        </div>
        <div className="ad-relay-col">
          <div className="ad-relay-group">
            <label className="ad-field">{t("admin.calls.relays.key")}<input className="ad-input" type="password" autoComplete="new-password" value={key}
              onChange={event => { setKey(event.target.value); setSaved(false); }}/></label>
            <p className="ad-hint">{t(profile.secretSet ? "admin.calls.relays.hasKey" : "admin.calls.relays.needsKey")}</p>
          </div>
          <div className="ad-relay-group">
            <label className="ad-field">{t("admin.calls.relays.lifetime")}<input className="ad-input" type="number" min={60} max={86400} required value={lifetime}
              onChange={event => { setLifetime(event.target.value); setSaved(false); }}/></label>
          </div>
        </div>
      </div>
      <div className="rg-relay-actions">
        <button type="submit" className="ad-button primary" disabled={busy || testing}>{t("admin.calls.relays.save")}</button>
        <button type="button" className="ad-button" data-testid="admin-turn-test-button" disabled={busy || testing} onClick={() => void testRelays()}>
          {testing ? t("admin.calls.relays.testing") : t("admin.calls.relays.test")}
        </button>
        {profile.managed && <button type="button" className="ad-button" disabled={busy || testing} onClick={() => void save(true)}>{t("admin.calls.relays.inherit")}</button>}
      </div>
    </form>}
    {error && <p className="ad-error" role="alert">{error}</p>}
    {saved && <p role="status">{t("admin.calls.relays.saved")}</p>}
    {probeReport && <div className="rg-relay-results" data-testid="admin-turn-test-results">
      <p className="rg-relay-summary">
        <strong>{t("admin.calls.relays.testSummary", { ok: probeReport.summary.ok, total: probeReport.summary.total })}</strong>{" "}
        <span className={`ad-status ${probeReport.summary.tls443Ok ? "rg-ok" : "rg-degraded"}`}>
          {t(probeReport.summary.tls443Ok ? "admin.calls.relays.tls443Ready" : "admin.calls.relays.tls443Missing")}
        </span>
      </p>
      {probeReport.results.length === 0
        ? <p className="ad-hint">{t("admin.calls.relays.testEmpty")}</p>
        : <table className="ad-table" aria-label={t("admin.calls.relays.testResultsLabel")}>
          <thead>
            <tr>
              <th>{t("admin.calls.relays.col.url")}</th>
              <th>{t("admin.calls.relays.col.transport")}</th>
              <th>{t("admin.calls.relays.col.state")}</th>
              <th>{t("admin.calls.relays.col.latency")}</th>
              <th>{t("admin.calls.relays.col.detail")}</th>
            </tr>
          </thead>
          <tbody>
            {probeReport.results.map((item) => <tr key={item.url}>
              <td><code className="ad-code">{item.url}</code></td>
              <td>
                <code className="ad-code">{item.transport.toUpperCase()}:{item.port}</code>
                {item.tls443 && <span className="ad-status rg-ok">{t("admin.calls.relays.tls443Badge")}</span>}
              </td>
              <td><span className={`ad-status ${item.ok ? "rg-ok" : "rg-failed"}`}>{t(item.ok ? "admin.operations.state.ok" : "admin.operations.state.failed")}</span></td>
              <td>{t("admin.calls.relays.latencyMs", { ms: item.latencyMs })}</td>
              <td>{item.detail}</td>
            </tr>)}
          </tbody>
        </table>}
    </div>}
  </section>;
}
