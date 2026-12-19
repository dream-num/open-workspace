import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type {
  DeliverabilityDnsRecord,
  DeliverabilityReport,
  DeliverabilityStatus,
  DeliverabilityTestSendOutcome,
  MailOverview,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./deliverability.css";

interface OrgDomain {
  domain: string;
  verifiedAt?: number;
}

function statusClass(status: DeliverabilityStatus): string {
  if (status === "fail") return "ad-status refused";
  if (status === "warn") return "ad-status planned";
  return "ad-status";
}

/** Admin › Apps › Mail: Deliverability & DNS live verification, copy-paste DNS records, and outside test send (BP42). */
export function DeliverabilityAdmin({ overview }: { overview: MailOverview }) {
  const t = useT();
  const [orgDomains, setOrgDomains] = useState<string[]>();
  const [domain, setDomain] = useState("");
  const [mailHost, setMailHost] = useState("");
  const [outboundIp, setOutboundIp] = useState("");
  const [records, setRecords] = useState<DeliverabilityDnsRecord[]>([]);
  const [report, setReport] = useState<DeliverabilityReport>();
  const [checking, setChecking] = useState(false);
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [error, setError] = useState("");

  // Diagnostic test send form state.
  const [testTo, setTestTo] = useState("");
  const [testFrom, setTestFrom] = useState("");
  const [sending, setSending] = useState(false);
  const [testOutcome, setTestOutcome] = useState<DeliverabilityTestSendOutcome>();
  const [sendError, setSendError] = useState("");

  useEffect(() => {
    void callCapability<OrgDomain[]>("organization.domain.list")
      .then((list) => setOrgDomains(list.map((entry) => entry.domain.toLowerCase())))
      .catch(() => setOrgDomains([]));
  }, []);

  const domainOptions = [...new Set([
    ...overview.domains.map((entry) => entry.toLowerCase()),
    ...(orgDomains ?? []),
  ])].sort();

  useEffect(() => {
    if (!domain && domainOptions.length) {
      setDomain(domainOptions[0]);
    }
  }, [domain, domainOptions]);

  const loadRecords = useCallback(async (targetDomain: string, host?: string, ip?: string) => {
    const clean = targetDomain.trim();
    if (!clean) return;
    setLoadingRecords(true);
    setError("");
    try {
      const answer = await mailApi.deliverabilityRecords({
        domain: clean,
        ...(host?.trim() ? { mailHost: host.trim() } : {}),
        ...(ip?.trim() ? { outboundIp: ip.trim() } : {}),
      });
      setRecords(answer.records);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoadingRecords(false);
    }
  }, []);

  useEffect(() => {
    const clean = domain.trim().toLowerCase();
    if (!clean || !domainOptions.includes(clean)) return;
    const timer = setTimeout(() => {
      void loadRecords(clean, mailHost, outboundIp);
    }, 150);
    return () => clearTimeout(timer);
  }, [domain, domainOptions.join(","), loadRecords]); // eslint-disable-line react-hooks/exhaustive-deps

  async function runCheck() {
    const clean = domain.trim();
    if (!clean || checking) return;
    setChecking(true);
    setError("");
    try {
      const result = await mailApi.deliverabilityCheck({
        domain: clean,
        ...(mailHost.trim() ? { mailHost: mailHost.trim() } : {}),
        ...(outboundIp.trim() ? { outboundIp: outboundIp.trim() } : {}),
      });
      setReport(result);
      setRecords(result.records);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setChecking(false);
    }
  }

  async function copyRecord(key: string, value: string) {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? "" : prev)), 2500);
    } catch {
      // Do not mark as copied when clipboard write fails.
    }
  }

  async function runTestSend() {
    if (!testTo.trim() || sending) return;
    setSending(true);
    setSendError("");
    setTestOutcome(undefined);
    try {
      const outcome = await mailApi.deliverabilityTestSend({
        to: testTo.trim(),
        ...(testFrom.trim() ? { from: testFrom.trim() } : {}),
        ...(domain.trim() ? { domain: domain.trim() } : {}),
      });
      setTestOutcome(outcome);
    } catch (failure) {
      setSendError(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  return <div className="ml-dlv">
    <form className="ad-filters ad-audit-filters" onSubmit={(event) => { event.preventDefault(); void runCheck(); }}>
      {domainOptions.length > 0 && <label className="ad-field">
        {t("mail.admin.deliverability.domainSelect")}
        <SelectControl
          className="ad-input"
          value={domainOptions.includes(domain.trim().toLowerCase()) ? domain.trim().toLowerCase() : ""}
          onChange={(event) => {
            if (event.target.value) {
              setDomain(event.target.value);
              setReport(undefined);
            }
          }}
        >
          <option value="">{t("mail.admin.deliverability.customDomain")}</option>
          {domainOptions.map((item) => <option key={item} value={item}>{item}</option>)}
        </SelectControl>
      </label>}
      <label className="ad-field">
        {t("mail.admin.deliverability.domain")}
        <input
          className="ad-input"
          type="text"
          required
          value={domain}
          placeholder={t("mail.admin.deliverability.domainPlaceholder")}
          onChange={(event) => setDomain(event.target.value)}
        />
      </label>
      <label className="ad-field">
        {t("mail.admin.deliverability.mailHost")}
        <input
          className="ad-input"
          type="text"
          value={mailHost}
          placeholder={domain ? `mail.${domain}` : t("mail.admin.deliverability.mailHostPlaceholder")}
          onChange={(event) => setMailHost(event.target.value)}
        />
      </label>
      <label className="ad-field">
        {t("mail.admin.deliverability.outboundIp")}
        <input
          className="ad-input"
          type="text"
          value={outboundIp}
          placeholder={t("mail.admin.deliverability.outboundIpPlaceholder")}
          onChange={(event) => setOutboundIp(event.target.value)}
        />
      </label>
      <div className="ad-actions">
        <button type="submit" className="ad-button primary" disabled={checking || !domain.trim()}>
          {checking ? t("mail.admin.deliverability.checking") : t("mail.admin.deliverability.runCheck")}
        </button>
        <button type="button" className="ad-button" disabled={loadingRecords || !domain.trim()} onClick={() => void loadRecords(domain, mailHost, outboundIp)}>
          {t("mail.admin.deliverability.refreshRecords")}
        </button>
      </div>
    </form>

    {(!orgDomains || loadingRecords) && <LoadingBar/>}
    {error && <p className="ad-error" role="alert">{error}</p>}

    {report && <>
      <div className="ml-dlv-summary" role="status">
        <span className={statusClass(report.status)}>{t(`mail.admin.deliverability.status.${report.status}`)}</span>
        <span className="ml-dlv-score">{t("mail.admin.deliverability.score", { score: report.score })}</span>
        <span className="ad-hint">{report.domain}{report.mailHost ? ` · ${report.mailHost}` : ""}</span>
        <span className={`ad-status${report.domainVerified ? "" : " not_loaded"}`}>
          {t(report.domainVerified ? "mail.admin.domainVerified" : "mail.admin.domainUnverified")}
        </span>
      </div>

      {report.warnings.length > 0 && <div className="ml-dlv-warnings" role="region" aria-label={t("mail.admin.deliverability.warningsTitle")}>
        <h4>{t("mail.admin.deliverability.warningsTitle")}</h4>
        <ul>
          {report.warnings.map((warning, idx) => <li key={idx}>{warning}</li>)}
        </ul>
      </div>}

      <div className="ml-dlv-table-wrap">
        <table className="ad-table" aria-label={t("mail.admin.deliverability.resultsTable")}>
          <thead>
            <tr>
              <th>{t("mail.admin.deliverability.col.check")}</th>
              <th>{t("mail.admin.deliverability.col.status")}</th>
              <th>{t("mail.admin.deliverability.col.details")}</th>
            </tr>
          </thead>
          <tbody>
            {report.checks.map((check) => <tr key={check.id}>
              <td>
                <strong>{check.label}</strong>
                <div className="ad-hint">{t(check.required ? "mail.admin.deliverability.required" : "mail.admin.deliverability.recommended")}</div>
              </td>
              <td>
                <span className={statusClass(check.status)}>{t(`mail.admin.deliverability.status.${check.status}`)}</span>
              </td>
              <td>
                <div>{check.summary}</div>
                {check.detail && <p className="ml-dlv-detail">{check.detail}</p>}
                {check.remediation && <p className="ml-dlv-remediation">{t("mail.admin.deliverability.fix", { tip: check.remediation })}</p>}
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </>}

    {records.length > 0 && <>
      <h4 className="ml-dlv-heading">{t("mail.admin.deliverability.recordsTitle")}</h4>
      <p className="ad-hint">{t("mail.admin.deliverability.recordsHint")}</p>
      <div className="ml-dlv-table-wrap">
        <table className="ad-table" aria-label={t("mail.admin.deliverability.recordsTable")}>
          <thead>
            <tr>
              <th>{t("mail.admin.deliverability.col.record")}</th>
              <th>{t("mail.admin.deliverability.col.type")}</th>
              <th>{t("mail.admin.deliverability.col.host")}</th>
              <th>{t("mail.admin.deliverability.col.value")}</th>
              <th/>
            </tr>
          </thead>
          <tbody>
            {records.map((record, index) => {
              const key = `${record.purpose}-${record.host}-${index}`;
              const displayValue = record.priority !== undefined ? `${record.priority} ${record.value}` : record.value;
              return <tr key={key}>
                <td>
                  <strong>{record.purpose.toUpperCase().replace("_", "-")}</strong>
                  <div className="ad-hint">{t(record.required ? "mail.admin.deliverability.required" : "mail.admin.deliverability.recommended")}</div>
                </td>
                <td><code className="ad-code">{record.type}</code></td>
                <td><code className="ml-dlv-code">{record.host}</code></td>
                <td>
                  <code className="ml-dlv-code">{displayValue}</code>
                  {record.note && <p className="ml-dlv-detail">{record.note}</p>}
                </td>
                <td>
                  <button type="button" className="ad-button" onClick={() => void copyRecord(key, displayValue)}>
                    {copiedKey === key ? t("mail.admin.deliverability.copied") : t("mail.admin.deliverability.copy")}
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </>}

    <div className="ml-dlv-test-box">
      <h4 className="ml-dlv-heading">{t("mail.admin.deliverability.testSendTitle")}</h4>
      <p className="ad-hint">{t("mail.admin.deliverability.testSendHint")}</p>
      <form className="ad-filters" onSubmit={(event) => { event.preventDefault(); void runTestSend(); }}>
        <label className="ad-field">
          {t("mail.admin.deliverability.testTo")}
          <input
            className="ad-input"
            type="email"
            required
            value={testTo}
            placeholder={t("mail.admin.deliverability.testToPlaceholder")}
            onChange={(event) => setTestTo(event.target.value)}
          />
        </label>
        <label className="ad-field">
          {t("mail.admin.deliverability.testFrom")}
          <input
            className="ad-input"
            type="email"
            value={testFrom}
            placeholder={domain ? `no-reply@${domain}` : t("mail.admin.deliverability.testFromPlaceholder")}
            onChange={(event) => setTestFrom(event.target.value)}
          />
        </label>
        <div className="ad-actions">
          <button type="submit" className="ad-button" disabled={sending || !testTo.trim()}>
            {sending ? t("mail.admin.deliverability.sending") : t("mail.admin.deliverability.sendTest")}
          </button>
        </div>
      </form>
      {sendError && <p className="ad-error" role="alert">{sendError}</p>}
      {testOutcome && <div role="status">
        <span className={`ad-status${testOutcome.ok ? "" : " refused"}`}>
          {t(testOutcome.ok ? "mail.admin.passed" : "mail.admin.failed")}
        </span>{" "}
        <span>{testOutcome.detail}</span>
        {testOutcome.preflightWarnings.length > 0 && <p className="ml-dlv-detail">
          {t("mail.admin.deliverability.preflightNote", { count: testOutcome.preflightWarnings.length })}
        </p>}
      </div>}
    </div>
  </div>;
}
