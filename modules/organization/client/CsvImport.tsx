import { useId, useState, type ChangeEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { memberCsvImportCapability, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import { capability, Failure, Heading, useReader, useRefusal } from "./shared";

/*
 * Directory › Bulk CSV import (BP31): two-step dry-run preview and apply wizard for onboarding and
 * updating organization members, titles, Google-style department paths, groups, roles, and states.
 */

const SAMPLE_CSV = [
  "email,name,role,status,title,department,groups,employee_id,cost_center",
  "alice@example.com,Alice Chen,member,active,Staff Engineer,/Engineering/Platform,Platform;Security,E-1001,CC-ENG",
  "bob@example.com,Bob Rivera,member,active,Product Designer,/Design,Design,E-1002,CC-DES",
].join("\n");

export default function CsvImport() {
  const t = useT();
  const id = useId();
  const reader = useReader();
  const refusal = useRefusal();
  const [csv, setCsv] = useState("");
  const [createDepartments, setCreateDepartments] = useState(true);
  const [createGroups, setCreateGroups] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<MemberCsvImportResult>();

  async function onFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setFailure("");
    setResult(undefined);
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
        <button type="button" className="ad-button" onClick={() => { setCsv(SAMPLE_CSV); setResult(undefined); setFailure(""); }}>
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
          onChange={(event) => { setCsv(event.target.value); setResult(undefined); }}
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
