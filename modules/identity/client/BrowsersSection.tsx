import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import type { BrowserView } from "@open-workspace/core/protection";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { passkeysHere } from "@open-workspace/client-core/own-account";
import { Monitor } from "@open-workspace/client-core/ui/icons";

/**
 * Browsers for protected files (EN2, ENT-021, ENT-023, ENT-026), after Google Account › Security › Your devices: each
 * browser that asked to open protected files, what it is, whether its key is in hardware, when it was last verified,
 * and its approvals; this browser asks for approval here, verifies again here, and revokes a lost one from here.
 * The places to ask for come in the address, `#/security?protect=<type>:<id>,…`, from a refusal of protected content.
 */
export function BrowsersSection() {
  const t = useT();
  const locale = useLocale();
  const [browsers, setBrowsers] = useState<BrowserView[] | null>();
  const [failure, setFailure] = useState("");
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);
  const asked = (new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("protect") ?? "").split(",").filter(Boolean)
    .map((entry) => { const at = entry.indexOf(":"); return { type: entry.slice(0, at), id: entry.slice(at + 1) }; }).filter((place) => place.type && place.id);
  const load = useCallback(async () => {
    try {
      // Asking the server who this browser is signs a proof when it has a key: the list then marks it.
      const here = await import("./browser-key").then((module) => module.currentBrowser()).catch(() => null);
      const { browsers: mine } = await callCapability<{ browsers: BrowserView[] }>("identity.browser.list");
      setBrowsers(mine.map((entry) => entry.key === here?.key ? { ...entry, current: true } : entry));
    } catch {
      setBrowsers(null);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium", timeStyle: "short" });
  async function attempt(work: () => Promise<unknown>, success: string) {
    setFailure("");
    setDone("");
    setBusy(true);
    try {
      await work();
      setDone(success);
      await load();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const keys = () => import("./browser-key");
  const current = browsers?.find((entry) => entry.current);
  const state = (entry: BrowserView) => entry.revokedAt ? t("identity.browsers.revoked", { date: date(entry.revokedAt) })
    : entry.approvals.some((approval) => approval.state === "approved") ? t("identity.browsers.approved")
    : entry.approvals.some((approval) => approval.state === "pending") ? t("identity.browsers.waiting") : t("identity.browsers.notApproved");

  return <section className="ca-card" aria-labelledby="sec-browsers">
    <header><Monitor size={24}/><div><h2 id="sec-browsers">{t("identity.browsers.title")}</h2><p>{t("identity.browsers.lead")}</p></div></header>
    {failure && <p className="ca-error" role="alert">{failure}</p>}
    {done && <p className="ca-row" role="status">{t(done)}</p>}
    {asked.length > 0 && <div className="ca-row">
      <h3>{t("identity.browsers.askTitle")}</h3>
      <p>{t("identity.browsers.askLead", { count: asked.length })}</p>
      <span>
        <button type="button" className="text-button" disabled={busy || !passkeysHere()} title={passkeysHere() ? undefined : t("identity.browsers.noAuthenticator")}
          onClick={() => void attempt(async () => (await keys()).requestApproval(asked), "identity.browsers.asked")}>{t("identity.browsers.ask")}</button>
      </span>
    </div>}
    {browsers === null && <p className="ca-row">{t("identity.browsers.unavailable")}</p>}
    {browsers && !browsers.length && <p className="ca-row">{t("identity.browsers.none")}</p>}
    {browsers && browsers.length > 0 && <ul className="ca-apps" aria-label={t("identity.browsers.title")}>
      {browsers.map((entry) => <li key={entry.key} className="ca-row">
        <div>
          <strong>{t("identity.browsers.name", { name: entry.name, system: entry.system })}{entry.current ? ` · ${t("identity.browsers.thisOne")}` : ""}</strong>
          <span>{entry.hardware ? t("identity.browsers.hardware") : t("identity.browsers.software")} · {state(entry)}</span>
          <span>{t("identity.browsers.verified", { date: date(entry.verifiedAt) })}</span>
        </div>
        <span>
          {entry.current && !entry.revokedAt && <button type="button" className="text-button" disabled={busy || !passkeysHere()}
            onClick={() => void attempt(async () => (await keys()).verifyAgain(), "identity.browsers.verifiedNow")}>{t("identity.browsers.verify")}</button>}
          {!entry.revokedAt && <button type="button" className="text-button" disabled={busy || !passkeysHere()} aria-label={t("identity.browsers.revokeOf", { name: entry.name, system: entry.system })}
            onClick={() => void attempt(async () => (await keys()).revokeBrowser(entry.key), "identity.browsers.revokedNow")}>{t("identity.browsers.revoke")}</button>}
        </span>
      </li>)}
    </ul>}
    {!current && !asked.length && browsers && <p className="ca-row ca-note">{t("identity.browsers.howToAsk")}</p>}
  </section>;
}
