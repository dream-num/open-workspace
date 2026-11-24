import { useCallback, useEffect, useState, type ReactNode } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { MailConnectionTest, MailOverview } from "@open-workspace/mail-contracts";

/*
 * Admin › Apps › Mail (MAIL-010, MAT-01): how the organization's mail stands, as rows of the console's settings.
 * Before an instance is connected it says "Not configured" and offers the three ways on: the local test, an instance
 * of the organization's own (the settings the console draws under this page), and a production instance by the
 * deployment guide, which comes with E5 and is shown disabled with why. Once connected it shows the state, the address,
 * the domains and the accounts, and tests the connection. Everything goes through Mail's capabilities, so the audit
 * log says who looked and who tested; the instance's credentials never reach this page.
 */

function Row({ id, title, hint, children }: { id: string; title: string; hint: string; children: ReactNode }) {
  return <section className="ad-setting" aria-labelledby={`mail-admin-${id}`}>
    <div className="ad-setting-head"><h3 id={`mail-admin-${id}`}>{title}</h3><p>{hint}</p></div>
    <div className="ad-setting-body">{children}</div>
  </section>;
}

export default function AdminMail() {
  const t = useT();
  const [overview, setOverview] = useState<MailOverview>();
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<MailConnectionTest>();
  const load = useCallback(() => {
    setError("");
    void callCapability<MailOverview>("mail.admin.overview.get").then(setOverview, (failure) => setError(errorText(failure)));
  }, []);
  useEffect(load, [load]);

  async function test() {
    setTesting(true);
    setError("");
    try {
      setTested(await callCapability<MailConnectionTest>("mail.admin.connection.test"));
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setTesting(false);
    }
  }

  const state = !overview ? "" : overview.mode === "off" ? t("mail.admin.notConfigured")
    : !overview.configured ? t("mail.admin.incomplete") : overview.ready ? t(overview.mode === "test" ? "mail.admin.runningTest" : "mail.admin.connected") : t("mail.admin.notAnswering");
  return <>
    <h1>{t("mail.admin.title")}</h1>
    <p className="ad-lead">{t("mail.admin.lead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {!overview && !error && <p role="status">{t("mail.admin.loading")}</p>}
    {overview && <div>
      <Row id="state" title={t("mail.admin.server")} hint={t("mail.admin.serverHint")}>
        <div className="ad-value"><span className={`ad-status${overview.ready ? "" : overview.mode === "off" ? " not_loaded" : " refused"}`}>{state}</span></div>
        {overview.reason && overview.mode !== "off" && <p className="ad-hint">{overview.reason}</p>}
        {!overview.selfHosted && <p className="ad-hint">{t("mail.admin.notOffered")}</p>}
        {overview.mode !== "off" && <div className="ad-actions">
          <button type="button" className="ad-button" disabled={testing} onClick={() => void test()}>{testing ? t("mail.admin.testing") : t("mail.admin.test")}</button>
        </div>}
        {tested && <ul className="ad-source" aria-label={t("mail.admin.testResults")}>
          {tested.checks.map((check) => <li key={check.step}>
            <span className={`ad-status${check.ok ? "" : " refused"}`}>{t(check.ok ? "mail.admin.passed" : "mail.admin.failed")}</span>{" "}
            {t(`mail.admin.check.${check.step}`)}{check.detail ? `: ${check.detail}` : ""}
          </li>)}
        </ul>}
      </Row>
      {overview.mode === "off" && overview.selfHosted && <>
        <Row id="test" title={t("mail.admin.startTest")} hint={t("mail.admin.startTestHint")}>
          <div className="ad-value"><code className="ad-code">{overview.testCommand}</code></div>
          <p className="ad-hint">{t("mail.admin.startTestThen")}</p>
          <div className="ad-actions"><button type="button" className="ad-button" onClick={load}>{t("mail.admin.checkAgain")}</button></div>
        </Row>
        <Row id="connect" title={t("mail.admin.connect")} hint={t("mail.admin.connectHint")}>
          <div className="ad-value">{t("mail.admin.connectHow")}</div>
        </Row>
        <Row id="production" title={t("mail.admin.production")} hint={t("mail.admin.productionHint")}>
          <div className="ad-actions"><button type="button" className="ad-button" disabled aria-describedby="mail-admin-production-why">{t("mail.admin.productionGuide")}</button></div>
          <p className="ad-hint" id="mail-admin-production-why">{t("mail.admin.productionLater")}</p>
        </Row>
      </>}
      {overview.mode !== "off" && <>
        <Row id="address" title={t("mail.admin.address")} hint={t("mail.admin.addressHint")}>
          <div className="ad-value">{overview.address ? <code className="ad-code">{overview.address}</code> : t("mail.admin.none")}</div>
          {overview.mode === "test" && <p className="ad-hint">{t("mail.admin.thisMachine")}</p>}
        </Row>
        <Row id="domains" title={t("mail.admin.domains")} hint={t("mail.admin.domainsHint")}>
          {overview.domains.length ? <ul className="ad-value" aria-label={t("mail.admin.domains")}>{overview.domains.map((domain) => <li key={domain}>{domain}</li>)}</ul>
            : <div className="ad-value">{t("mail.admin.none")}</div>}
          <p className="ad-hint">{t("mail.admin.accounts", { count: overview.accounts })}</p>
        </Row>
        {overview.mode === "test" && <Row id="mailboxes" title={t("mail.admin.testMailboxes")} hint={t("mail.admin.testMailboxesHint")}>
          {overview.testMailboxes.length ? <ul className="ad-value" aria-label={t("mail.admin.testMailboxes")}>
            {overview.testMailboxes.map((mailbox) => <li key={mailbox.address}>{mailbox.name} &lt;{mailbox.address}&gt;</li>)}
          </ul> : <div className="ad-value">{t("mail.admin.none")}</div>}
          <div className="ad-actions"><button type="button" className="ad-button" disabled aria-describedby="mail-admin-webmail-why">{t("mail.admin.openWebMail")}</button></div>
          <p className="ad-hint" id="mail-admin-webmail-why">{t("mail.admin.webMailLater")}</p>
        </Row>}
      </>}
    </div>}
    <h2>{t("mail.admin.settings")}</h2>
  </>;
}
