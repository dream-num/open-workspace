import { useEffect, useId, useMemo, useState, type ChangeEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { Download, Upload } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  type ActivationEmailDelivery,
  type IssuedActivationCode,
} from "@open-workspace/core/accounts";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { memberCsvImportCapability, parseCsvTable, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import type { MailSenderView } from "@open-workspace/core/notification";
import { capability, Failure, Heading, useDate, useReader, useRefusal } from "./shared";
import {
  ActivationEmailBanner,
  downloadDistributionCsv,
  EXPIRY_HOUR_OPTIONS,
  issueActivationInChunks,
  OUTBOUND_SETTINGS_HREF,
  useCopyFeedback,
} from "./UserOnboardingDialogs";

/*
 * Directory › Bulk CSV import (BP31 + O3): two-step dry-run preview and apply wizard for onboarding and
 * updating organization members, titles, Google-style department paths, groups, roles, and states,
 * followed by one-click batch activation code/link generation and formula-safe distribution CSV export.
 */

const SAMPLE_CSV = [
  "email,name,role,status,title,department,groups,employee_id,cost_center,manager_email",
  "alice@example.com,Alice Chen,member,active,Staff Engineer,/Engineering/Platform,Platform;Security,E-1001,CC-ENG,",
  "bob@example.com,Bob Rivera,member,active,Product Designer,/Design,Design,E-1002,CC-DES,alice@example.com",
].join("\n");

function downloadTemplateCsv() {
  const content = `\uFEFF${SAMPLE_CSV.replaceAll("\n", "\r\n")}\r\n`;
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "open-workspace-members-template.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Finds normalized emails in the imported CSV that carry a non-empty `employee_id` / `employee_number`. */
function emailsWithEmployeeIdFromCsv(csv: string): Set<string> {
  const parsed = parseCsvTable(csv);
  const out = new Set<string>();
  if ("error" in parsed) return out;
  const emailCol = ["email", "user_email", "username", "mail"].map((alias) => parsed.headers.indexOf(alias)).find((idx) => idx !== -1) ?? -1;
  const empCol = ["employee_id", "employee_number"].map((alias) => parsed.headers.indexOf(alias)).find((idx) => idx !== -1) ?? -1;
  if (emailCol === -1 || empCol === -1) return out;
  const seen = new Set<string>();
  for (const cells of parsed.rows) {
    const email = (cells[emailCol] ?? "").trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const emp = (cells[empCol] ?? "").trim();
    if (emp) out.add(email);
  }
  return out;
}

export default function CsvImport() {
  const t = useT();
  const id = useId();
  const date = useDate();
  const reader = useReader(adminPrivilegeIds.peopleManage);
  const refusal = useRefusal();
  const session = useSession();
  const organizationName = session?.principal?.workspace?.name ?? "";

  const [csv, setCsv] = useState("");
  const [appliedCsv, setAppliedCsv] = useState("");
  const [createDepartments, setCreateDepartments] = useState(true);
  const [createGroups, setCreateGroups] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<MemberCsvImportResult>();
  const [mailReady, setMailReady] = useState(false);

  // Post-import one-time batch activation state.
  const [expiresInHours, setExpiresInHours] = useState<number>(72);
  const [requireEmployeeId, setRequireEmployeeId] = useState(false);
  const [sendEmail, setSendEmail] = useState(false);
  const [activationBusy, setActivationBusy] = useState(false);
  const [activationFailure, setActivationFailure] = useState("");
  const [issuedActivations, setIssuedActivations] = useState<IssuedActivationCode[]>([]);
  const [emailDelivery, setEmailDelivery] = useState<ActivationEmailDelivery>();
  const { copiedKey, copy: copyValue, reset: resetCopy } = useCopyFeedback(setActivationFailure);

  useEffect(() => {
    if (!reader.administers) return;
    let active = true;
    capability<MailSenderView>("outbound.sender.get")
      .then((view) => { if (active) setMailReady(view.state === "ready"); })
      .catch(() => { if (active) setMailReady(false); });
    return () => { active = false; };
  }, [reader.administers]);

  function clearActivationState() {
    setIssuedActivations([]);
    setActivationFailure("");
    setEmailDelivery(undefined);
    resetCopy();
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
      if (!dryRun) {
        setAppliedCsv(csv);
        setRequireEmployeeId(false);
      }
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

  const createdEmailsWithEmployeeId = useMemo(
    () => emailsWithEmployeeIdFromCsv(appliedCsv),
    [appliedCsv],
  );

  const missingEmployeeIdCount = useMemo(
    () => createdMembers.filter((row) => !createdEmailsWithEmployeeId.has(row.email.toLowerCase())).length,
    [createdMembers, createdEmailsWithEmployeeId],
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
    resetCopy();
    try {
      const answer = await issueActivationInChunks({
        items: createdMembers.map((row) => ({
          userId: row.userId!,
          email: row.email,
          requireEmployeeId: requireEmployeeId && createdEmailsWithEmployeeId.has(row.email.toLowerCase()),
        })),
        expiresInHours,
        requireEmployeeId: false,
        sendEmail: mailReady && sendEmail,
      });
      setIssuedActivations(answer.issued);
      setEmailDelivery(answer.emailDelivery);
    } catch (error) {
      setActivationFailure(refusal(error));
    } finally {
      setActivationBusy(false);
    }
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
          <Upload size={16}/>
          {t("organization.csv.uploadFile")}
          <input id={`${id}-file`} type="file" accept=".csv,text/csv" className="og-hidden" onChange={(event) => void onFileSelected(event)}/>
        </label>
        <button type="button" className="ad-button" onClick={downloadTemplateCsv}>
          <Download size={16}/>
          {t("organization.csv.downloadTemplate")}
        </button>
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

    {reader.holds(adminPrivilegeIds.identityActivationsManage) && createdMembers.length > 0 && (
      <section className="og-dept-card og-csv-card og-activation-card" aria-labelledby={`${id}-activate`}>
        <h2 id={`${id}-activate`}>{t("organization.csv.activation.title")}</h2>
        <p className="og-hint">{t("organization.csv.activation.lead", { count: createdMembers.length })}</p>
        <Failure text={activationFailure}/>

        <div className="og-activation-controls">
          <label className="og-field og-expiry-field" htmlFor={`${id}-expiry`}>
            {t("organization.activation.expiryLabel")}
            <SelectControl
              id={`${id}-expiry`}
              value={expiresInHours}
              disabled={activationBusy}
              onChange={(event) => setExpiresInHours(Number(event.target.value))}
            >
              {EXPIRY_HOUR_OPTIONS.map((option) => (
                <option key={option.hours} value={option.hours}>{t(option.labelKey)}</option>
              ))}
            </SelectControl>
          </label>
        </div>

        <div className="og-check-group">
          <label className="og-check">
            <input
              type="checkbox"
              checked={missingEmployeeIdCount < createdMembers.length && requireEmployeeId}
              disabled={activationBusy || missingEmployeeIdCount === createdMembers.length}
              aria-describedby={missingEmployeeIdCount === createdMembers.length ? `${id}-emp-hint` : undefined}
              onChange={(event) => setRequireEmployeeId(event.target.checked)}
            />
            <span>{t("organization.csv.activation.requireEmployeeId")}</span>
          </label>
          {missingEmployeeIdCount === createdMembers.length && (
            <p id={`${id}-emp-hint`} className="og-check-hint">{t("organization.activation.noneHaveEmployeeId")}</p>
          )}
        </div>
        {requireEmployeeId && missingEmployeeIdCount > 0 && missingEmployeeIdCount < createdMembers.length && (
          <p className="og-lock-banner" role="status">
            {t("organization.activation.partialEmployeeIdWarning", {
              missing: missingEmployeeIdCount,
              total: createdMembers.length,
            })}
          </p>
        )}

        <div className="og-check-group">
          <label className="og-check">
            <input
              type="checkbox"
              checked={mailReady && sendEmail}
              disabled={activationBusy || !mailReady}
              aria-describedby={!mailReady ? `${id}-mail-hint` : undefined}
              onChange={(event) => setSendEmail(event.target.checked)}
            />
            <span>{t("organization.csv.activation.sendEmail")}</span>
          </label>
          {!mailReady && (
            <p id={`${id}-mail-hint`} className="og-check-hint">
              {t("organization.activation.mailNotReadyHint")}{" "}
              <a href={OUTBOUND_SETTINGS_HREF} className="og-link">{t("organization.users.workspaceMail")}</a>
            </p>
          )}
        </div>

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
            <button
              type="button"
              className="ad-button"
              onClick={() => downloadDistributionCsv(issuedActivations, (entry) => memberNameById.get(entry.userId) ?? entry.email)}
            >
              <Download size={16}/>
              {t("organization.csv.activation.downloadCsv")}
            </button>
          )}
        </div>

        <p className="og-hint">
          {t("organization.csv.activation.manageInUsersHint")}{" "}
          <a href="#/admin/p/organization.users" className="og-link">{t("organization.csv.activation.openUsers")}</a>
        </p>

        {issuedActivations.length > 0 && (
          <div className="og-activation-results">
            <p className="og-lock-banner" role="alert">{t("organization.csv.activation.securityWarning")}</p>
            <ActivationEmailBanner delivery={emailDelivery} />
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
                    const msgKey = `msg:${entry.id}`;
                    const shareMessage = t("organization.activation.copyMessageBody", {
                      organization: organizationName || t("organization.users.thisOrganization"),
                      email: entry.email,
                      link: entry.link,
                      code: entry.code,
                      expires: date(entry.expiresAt),
                    });
                    return (
                      <tr key={entry.id}>
                        <td>{displayName}</td>
                        <td>{entry.email}</td>
                        <td><code className="ad-code">{entry.code}</code></td>
                        <td className="og-activation-link-cell"><code className="ad-code">{entry.link}</code></td>
                        <td>{date(entry.expiresAt)}</td>
                        <td className="og-row-actions">
                          <div className="og-users-actions">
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
                            <button
                              type="button"
                              className="ad-button"
                              onClick={() => void copyValue(msgKey, shareMessage)}
                            >
                              {copiedKey === msgKey
                                ? t("organization.csv.activation.copied")
                                : t("organization.users.copyMessage")}
                            </button>
                          </div>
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
      <div className="og-csv-stats" aria-hidden="true">
        {result.created > 0 && <span className="ad-status">{t("organization.csv.statCreated", { count: result.created })}</span>}
        {result.updated > 0 && <span className="ad-status og-stat-neutral">{t("organization.csv.statUpdated", { count: result.updated })}</span>}
        {result.suspended > 0 && <span className="ad-status og-suspended">{t("organization.csv.statSuspended", { count: result.suspended })}</span>}
        {result.reactivated > 0 && <span className="ad-status">{t("organization.csv.statReactivated", { count: result.reactivated })}</span>}
        {result.errors > 0 && <span className="ad-status og-suspended">{t("organization.csv.statErrors", { count: result.errors })}</span>}
      </div>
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
