import { useId, useMemo, useState, type ChangeEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import {
  accountCapabilities,
  type IssueActivationBatchInput,
  type IssueActivationBatchOutput,
  type IssuedActivationCode,
} from "@open-workspace/core/accounts";
import { memberCsvImportCapability, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import { capability, Failure, Heading, useDate, useReader, useRefusal } from "./shared";

/*
 * Directory › Bulk CSV import (BP31 + O3): two-step dry-run preview and apply wizard for onboarding and
 * updating organization members, titles, Google-style department paths, groups, roles, and states,
 * followed by one-click batch activation code/link generation and formula-safe distribution CSV export.
 */

const SAMPLE_CSV = [
  "email,name,role,status,title,department,groups,employee_id,cost_center",
  "alice@example.com,Alice Chen,member,active,Staff Engineer,/Engineering/Platform,Platform;Security,E-1001,CC-ENG",
  "bob@example.com,Bob Rivera,member,active,Product Designer,/Design,Design,E-1002,CC-DES",
].join("\n");

/** Neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`, tab, CR) and quotes RFC 4180 CSV cells. */
function safeDistributionCsvCell(value: string): string {
  const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(neutralized) ? `"${neutralized.replaceAll("\"", "\"\"")}"` : neutralized;
}

export default function CsvImport() {
  const t = useT();
  const id = useId();
  const date = useDate();
  const reader = useReader();
  const refusal = useRefusal();
  const [csv, setCsv] = useState("");
  const [createDepartments, setCreateDepartments] = useState(true);
  const [createGroups, setCreateGroups] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<MemberCsvImportResult>();

  // Post-import one-time batch activation state.
  const [requireEmployeeId, setRequireEmployeeId] = useState(false);
  const [sendEmail, setSendEmail] = useState(false);
  const [activationBusy, setActivationBusy] = useState(false);
  const [activationFailure, setActivationFailure] = useState("");
  const [issuedActivations, setIssuedActivations] = useState<IssuedActivationCode[]>([]);
  const [emailRequestedOnIssue, setEmailRequestedOnIssue] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");

  function clearActivationState() {
    setIssuedActivations([]);
    setActivationFailure("");
    setEmailRequestedOnIssue(false);
    setCopiedKey("");
  }

  async function onFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setFailure("");
    setResult(undefined);
    clearActivationState();
    try {
      const content = await file.text();
      setCsv(content);
    } catch {
      setFailure(t("organization.csv.readError"));
    }
  }

  async function runImport(dryRun: boolean) {
    if (!csv.trim()) return;
    setBusy(true);
    setFailure("");
    clearActivationState();
    try {
      const answer = await capability<MemberCsvImportResult>(memberCsvImportCapability.id, {
        csv,
        dryRun,
        createDepartments,
        createGroups,
      });
      setResult(answer);
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  const createdMembers = useMemo(
    () => (result && !result.dryRun
      ? result.rows.filter((row) => row.action === "create" && Boolean(row.userId))
      : []),
    [result],
  );

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of createdMembers) {
      if (row.userId) map.set(row.userId, row.name || row.email);
    }
    return map;
  }, [createdMembers]);

  async function generateActivations() {
    if (!createdMembers.length) return;
    setActivationBusy(true);
    setActivationFailure("");
    setCopiedKey("");
    try {
      const payload: IssueActivationBatchInput = {
        items: createdMembers.map((row) => ({
          userId: row.userId!,
          email: row.email,
          requireEmployeeId,
        })),
        requireEmployeeId,
        sendEmail,
      };
      const answer = await capability<IssueActivationBatchOutput>(
        accountCapabilities.issueActivationBatch.id,
        payload,
      );
      setIssuedActivations(answer.issued ?? []);
      setEmailRequestedOnIssue(sendEmail);
    } catch (error) {
      setActivationFailure(refusal(error));
    } finally {
      setActivationBusy(false);
    }
  }

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedKey(key);
    } catch {
      setActivationFailure(t("organization.csv.activation.copyError"));
    }
  }

  function downloadDistributionCsv() {
    if (!issuedActivations.length) return;
    const header = "name,email,activation_code,activation_link,expires_at";
    const lines = issuedActivations.map((entry) => {
      const displayName = memberNameById.get(entry.userId) ?? entry.email;
      return [
        displayName,
        entry.email,
        entry.code,
        entry.link,
        new Date(entry.expiresAt).toISOString(),
      ].map(safeDistributionCsvCell).join(",");
    });
    const content = `\uFEFF${[header, ...lines].join("\r\n")}\r\n`;
    const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "activation-codes.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  const actionableCount = result ? result.created + result.updated + result.suspended + result.reactivated : 0;

  return <>
    <Heading title={t("organization.csv.title")} lead={t("organization.csv.lead")}>
      <a href="#/admin/p/organization.users" className="ad-button">{t("organization.csv.backToUsers")}</a>
    </Heading>

    {!reader.administers && <p className="ad-error" role="alert">{t("organization.csv.adminOnly")}</p>}
    <Failure text={failure}/>

    {reader.administers && <section className="og-dept-card og-csv-card" aria-labelledby={`${id}-input`}>
      <h2 id={`${id}-input`}>{t("organization.csv.stepInput")}</h2>
      <p className="og-hint">{t("organization.csv.columnsHint")}</p>

      <div className="og-inline">
        <label className="ad-button" htmlFor={`${id}-file`}>
          {t("organization.csv.uploadFile")}
          <input id={`${id}-file`} type="file" accept=".csv,text/csv" className="og-hidden" onChange={(event) => void onFileSelected(event)}/>
        </label>
        <button type="button" className="ad-button" onClick={() => { setCsv(SAMPLE_CSV); setResult(undefined); setFailure(""); clearActivationState(); }}>
          {t("organization.csv.loadSample")}
        </button>
      </div>

      <label className="og-field" htmlFor={`${id}-csv`}>
        {t("organization.csv.pasteLabel")}
        <textarea
          id={`${id}-csv`}
          rows={8}
          value={csv}
          placeholder={SAMPLE_CSV}
          onChange={(event) => { setCsv(event.target.value); setResult(undefined); clearActivationState(); }}
        />
      </label>

      <label className="og-check">
        <input type="checkbox" checked={createDepartments} onChange={(event) => setCreateDepartments(event.target.checked)}/>
        {t("organization.csv.createDepartments")}
      </label>
      <label className="og-check">
        <input type="checkbox" checked={createGroups} onChange={(event) => setCreateGroups(event.target.checked)}/>
        {t("organization.csv.createGroups")}
      </label>

      <div className="og-csv-actions">
        <button type="button" className="ad-button primary" disabled={busy || !csv.trim()} onClick={() => void runImport(true)}>
          {t("organization.csv.previewButton")}
        </button>
        {result && result.dryRun && <button
          type="button"
          className="ad-button primary"
          disabled={busy || actionableCount === 0}
          onClick={() => void runImport(false)}
        >
          {t("organization.csv.applyButton", { count: actionableCount })}
        </button>}
      </div>
    </section>}

    {reader.administers && createdMembers.length > 0 && (
      <section className="og-dept-card og-csv-card og-activation-card" aria-labelledby={`${id}-activate`}>
        <h2 id={`${id}-activate`}>{t("organization.csv.activation.title")}</h2>
        <p className="og-hint">{t("organization.csv.activation.lead", { count: createdMembers.length })}</p>
        <Failure text={activationFailure}/>

        <label className="og-check">
          <input
            type="checkbox"
            checked={requireEmployeeId}
            disabled={activationBusy}
            onChange={(event) => setRequireEmployeeId(event.target.checked)}
          />
          {t("organization.csv.activation.requireEmployeeId")}
        </label>
        <label className="og-check">
          <input
            type="checkbox"
            checked={sendEmail}
            disabled={activationBusy}
            onChange={(event) => setSendEmail(event.target.checked)}
          />
          {t("organization.csv.activation.sendEmail")}
        </label>

        <div className="og-csv-actions">
          <button
            type="button"
            className="ad-button primary"
            disabled={activationBusy}
            onClick={() => void generateActivations()}
          >
            {activationBusy
              ? t("organization.csv.activation.generating")
              : t("organization.csv.activation.generateButton")}
          </button>
          {issuedActivations.length > 0 && (
            <button type="button" className="ad-button" onClick={downloadDistributionCsv}>
              {t("organization.csv.activation.downloadCsv")}
            </button>
          )}
        </div>

        {issuedActivations.length > 0 && (
          <div className="og-activation-results">
            <p className="og-lock-banner" role="alert">{t("organization.csv.activation.securityWarning")}</p>
            {emailRequestedOnIssue && (
              <p className="og-hint" role="status">{t("organization.csv.activation.emailNote")}</p>
            )}
            <div className="og-csv-scroll">
              <table className="ad-table og-table" aria-label={t("organization.csv.activation.title")}>
                <thead><tr>
                  <th>{t("organization.name")}</th>
                  <th>{t("organization.email")}</th>
                  <th>{t("organization.csv.activation.colCode")}</th>
                  <th>{t("organization.csv.activation.colLink")}</th>
                  <th>{t("organization.csv.activation.colExpires")}</th>
                  <th><span className="og-hidden">{t("organization.actions")}</span></th>
                </tr></thead>
                <tbody>
                  {issuedActivations.map((entry) => {
                    const displayName = memberNameById.get(entry.userId) ?? entry.email;
                    const codeKey = `code:${entry.id}`;
                    const linkKey = `link:${entry.id}`;
                    return (
                      <tr key={entry.id}>
                        <td>{displayName}</td>
                        <td>{entry.email}</td>
                        <td><code className="ad-code">{entry.code}</code></td>
                        <td className="og-activation-link-cell"><code className="ad-code">{entry.link}</code></td>
                        <td>{date(entry.expiresAt)}</td>
                        <td className="og-row-actions">
                          <button
                            type="button"
                            className="ad-button"
                            onClick={() => void copyValue(codeKey, entry.code)}
                          >
                            {copiedKey === codeKey
                              ? t("organization.csv.activation.copied")
                              : t("organization.csv.activation.copyCode")}
                          </button>
                          <button
                            type="button"
                            className="ad-button"
                            onClick={() => void copyValue(linkKey, entry.link)}
                          >
                            {copiedKey === linkKey
                              ? t("organization.csv.activation.copied")
                              : t("organization.csv.activation.copyLink")}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    )}

    {result && <section className="og-section" aria-labelledby={`${id}-preview`}>
      <h2 id={`${id}-preview`}>{t(result.dryRun ? "organization.csv.previewHeading" : "organization.csv.appliedHeading")}</h2>
      <p className="ad-message" role="status">
        {t(result.dryRun ? "organization.csv.previewSummary" : "organization.csv.appliedSummary", {
          total: result.totalRows,
          created: result.created,
          updated: result.updated,
          suspended: result.suspended,
          reactivated: result.reactivated,
          errors: result.errors,
        })}
      </p>
      {(result.departmentsCreated.length > 0 || result.groupsCreated.length > 0) && <p className="og-hint">
        {result.departmentsCreated.length > 0 && <>{t("organization.csv.newDepartments", { list: result.departmentsCreated.join(", ") })} </>}
        {result.groupsCreated.length > 0 && <>{t("organization.csv.newGroups", { list: result.groupsCreated.join(", ") })}</>}
      </p>}
      <div className="og-csv-scroll">
        <table className="ad-table og-table" aria-label={t("organization.csv.previewHeading")}>
          <thead><tr>
            <th>{t("organization.csv.colRow")}</th>
            <th>{t("organization.email")}</th>
            <th>{t("organization.name")}</th>
            <th>{t("organization.csv.colAction")}</th>
            <th>{t("organization.csv.colDetails")}</th>
          </tr></thead>
          <tbody>{result.rows.map((row) => <tr key={`${row.row}-${row.email}`}>
            <td>{row.row}</td>
            <td>{row.email || "—"}</td>
            <td>{row.name || "—"}</td>
            <td>
              <span className={`ad-status${row.action === "error" || row.action === "suspend" ? " og-suspended" : ""}`}>
                {t(`organization.csv.action.${row.action}`)}
              </span>
            </td>
            <td>{row.error ? <span className="ad-error">{row.error}</span> : (row.changes.join("; ") || "—")}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>}
  </>;
}
