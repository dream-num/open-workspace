import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  LEARNING_DATASET_KINDS, LEARNING_EXPORT_FORMATS, LEARNING_EXPORT_TARGETS,
  type LearningCapturePolicy, type LearningDatasetDefinition, type LearningDatasetKind,
  type LearningErasureRecord, type LearningExportFormat, type LearningExportJob,
  type LearningExportTarget, type LearningRelease, type LearningReleaseSample,
  type ModelEvaluationRecord, type ModelRolloutRule,
} from "@open-workspace/core/learning";

interface DeptSummary { id: string; name: string; displayPath?: string }
interface ConnectionEntry { id: string; name: string; preset: string; enabled: boolean }
interface ModelEntry { connection: string; connectionName: string; model: string; name: string; enabled: boolean }
interface UseEntry { id: string; label: string; model?: { connection: string; model: string } }

export default function LearningDataTab() {
  const t = useT();
  const [policies, setPolicies] = useState<LearningCapturePolicy[]>([]);
  const [defaultNotice, setDefaultNotice] = useState("");
  const [datasets, setDatasets] = useState<LearningDatasetDefinition[]>([]);
  const [releases, setReleases] = useState<LearningRelease[]>([]);
  const [exportsList, setExportsList] = useState<LearningExportJob[]>([]);
  const [erasures, setErasures] = useState<LearningErasureRecord[]>([]);
  const [evaluations, setEvaluations] = useState<ModelEvaluationRecord[]>([]);
  const [rollouts, setRollouts] = useState<ModelRolloutRule[]>([]);
  const [departments, setDepartments] = useState<DeptSummary[]>([]);
  const [connections, setConnections] = useState<ConnectionEntry[]>([]);
  const [models, setModels] = useState<ModelEntry[]>([]);
  const [uses, setUses] = useState<UseEntry[]>([]);

  const [selectedReleaseId, setSelectedReleaseId] = useState("");
  const [samples, setSamples] = useState<LearningReleaseSample[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");

  // Policy form state
  const [policyScopeType, setPolicyScopeType] = useState<"organization" | "department">("organization");
  const [policyDeptId, setPolicyDeptId] = useState("");
  const [policyApp, setPolicyApp] = useState("*");
  const [policyStructure, setPolicyStructure] = useState(true);
  const [policyContent, setPolicyContent] = useState(false);
  const [policyNotice, setPolicyNotice] = useState("");

  // Dataset definition form state
  const [dsName, setDsName] = useState("");
  const [dsDesc, setDsDesc] = useState("");
  const [dsKinds, setDsKinds] = useState<LearningDatasetKind[]>(["trajectories", "preference_pairs"]);
  const [dsApps, setDsApps] = useState("");
  const [dsDepts, setDsDepts] = useState("");
  const [dsExcludedProviders, setDsExcludedProviders] = useState("");

  // Export form state
  const [exportReleaseId, setExportReleaseId] = useState("");
  const [exportFormat, setExportFormat] = useState<LearningExportFormat>("trl_jsonl");
  const [exportTarget, setExportTarget] = useState<LearningExportTarget>("download");
  const [exportRepoOrPrefix, setExportRepoOrPrefix] = useState("");
  const [exportConnectionId, setExportConnectionId] = useState("");

  // Eval & rollout form state
  const [evalName, setEvalName] = useState("");
  const [evalReleaseId, setEvalReleaseId] = useState("");
  const [evalUseId, setEvalUseId] = useState("");
  const [evalCandidateKey, setEvalCandidateKey] = useState("");
  const [rolloutDeptId, setRolloutDeptId] = useState("");
  const [rolloutPct, setRolloutPct] = useState(100);

  const loadAll = useCallback(async () => {
    try {
      const [polRes, dsRes, relRes, expRes, eraRes, evalRes, rollRes, deptRes, connRes, modRes, useRes] = await Promise.all([
        capability<{ policies: LearningCapturePolicy[]; defaultNotice: string }>("models.learning.policy.list", {}),
        capability<{ datasets: LearningDatasetDefinition[] }>("models.learning.dataset.list", {}),
        capability<{ releases: LearningRelease[] }>("models.learning.release.list", {}),
        capability<{ exports: LearningExportJob[] }>("models.learning.export.list", {}),
        capability<{ erasures: LearningErasureRecord[] }>("models.learning.erasure.list", {}),
        capability<{ evaluations: ModelEvaluationRecord[] }>("models.learning.evaluation.list", {}),
        capability<{ rollouts: ModelRolloutRule[] }>("models.learning.rollout.list", {}),
        capability<{ departments: DeptSummary[] }>("organization.department.list", {}).catch(() => ({ departments: [] as DeptSummary[] })),
        capability<ConnectionEntry[]>("models.connection.list", {}).catch(() => [] as ConnectionEntry[]),
        capability<ModelEntry[]>("models.model.list", {}).catch(() => [] as ModelEntry[]),
        capability<{ uses: UseEntry[] }>("models.use.list", {}).catch(() => ({ uses: [] as UseEntry[] })),
      ]);
      setPolicies(polRes.policies);
      setDefaultNotice(polRes.defaultNotice);
      setDatasets(dsRes.datasets);
      setReleases(relRes.releases);
      setExportsList(expRes.exports);
      setErasures(eraRes.erasures);
      setEvaluations(evalRes.evaluations);
      setRollouts(rollRes.rollouts);
      setDepartments(deptRes.departments ?? []);
      setConnections(Array.isArray(connRes) ? connRes.filter((c) => c.enabled) : []);
      setModels(Array.isArray(modRes) ? modRes.filter((m) => m.enabled) : []);
      setUses(Array.isArray(useRes?.uses) ? useRes.uses : []);
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    }
  }, []);

  useEffect(() => { void loadAll(); }, [loadAll]);

  useEffect(() => {
    if (!exportsList.some((e) => e.status === "queued" || e.status === "running")) return;
    const timer = setTimeout(() => { void loadAll(); }, 750);
    return () => clearTimeout(timer);
  }, [exportsList, loadAll]);

  useEffect(() => {
    if (!selectedReleaseId) { setSamples([]); return; }
    let current = true;
    void capability<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: selectedReleaseId })
      .then((res) => { if (current) setSamples(res.samples); }, (err) => { if (current) setFailure(errorText(err)); });
    return () => { current = false; };
  }, [selectedReleaseId, releases]);

  async function savePolicy(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.policy.set", {
        scopeType: policyScopeType,
        ...(policyScopeType === "department" ? { scopeId: policyDeptId } : {}),
        app: policyApp.trim() || "*",
        structureCapture: policyStructure,
        contentCapture: policyContent,
        ...(policyNotice.trim() ? { employeeNotice: policyNotice.trim() } : {}),
      });
      setStatusNote(t("models.learning.policySaved"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function createDataset(event: FormEvent) {
    event.preventDefault();
    if (!dsName.trim() || !dsKinds.length) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.dataset.create", {
        name: dsName.trim(),
        description: dsDesc.trim(),
        kinds: dsKinds,
        apps: dsApps.split(",").map((s) => s.trim()).filter(Boolean),
        departments: dsDepts.split(",").map((s) => s.trim()).filter(Boolean),
        excludedProviders: dsExcludedProviders.split(",").map((s) => s.trim()).filter(Boolean),
      });
      setDsName(""); setDsDesc("");
      setStatusNote(t("models.learning.datasetCreated"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function buildRelease(datasetId: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const built = await capability<LearningRelease>("models.learning.release.build", { datasetId });
      setSelectedReleaseId(built.id);
      setExportReleaseId(built.id);
      setEvalReleaseId(built.id);
      setStatusNote(t("models.learning.releaseBuilt", { version: built.releaseNumber, count: built.stats.includedCount }));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function reviewSample(releaseId: string, sampleId: string, decision: "approved" | "rejected") {
    setBusy(true); setFailure("");
    try {
      await capability("models.learning.sample.review", { releaseId, sampleId, decision });
      await loadAll();
      const refreshed = await capability<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId });
      setSamples(refreshed.samples);
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function approveRelease(id: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.release.approve", { id });
      setStatusNote(t("models.learning.releaseApproved"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function runExport(event: FormEvent) {
    event.preventDefault();
    const targetRelease = exportReleaseId || selectedReleaseId;
    if (!targetRelease) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.export.create", {
        releaseId: targetRelease,
        target: exportTarget,
        format: exportFormat,
        ...(exportTarget === "s3" && exportRepoOrPrefix.trim() ? { prefix: exportRepoOrPrefix.trim() } : {}),
        ...(exportTarget === "huggingface" && exportRepoOrPrefix.trim() ? { repoId: exportRepoOrPrefix.trim() } : {}),
        ...(exportTarget === "provider_api" && exportConnectionId ? { connectionId: exportConnectionId } : {}),
      });
      setStatusNote(t("models.learning.exportStarted"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function runEvaluation(event: FormEvent) {
    event.preventDefault();
    const sep = evalCandidateKey.indexOf("/");
    if (!evalReleaseId || !evalUseId || sep < 0) return;
    const candidateModel = { connection: evalCandidateKey.slice(0, sep), model: evalCandidateKey.slice(sep + 1) };
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.evaluation.run", {
        name: evalName.trim() || `Eval ${evalUseId}`,
        releaseId: evalReleaseId,
        useId: evalUseId,
        candidateModel,
      });
      setStatusNote(t("models.learning.evalCompleted"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function createRollout(event: FormEvent) {
    event.preventDefault();
    const sep = evalCandidateKey.indexOf("/");
    if (!evalUseId || sep < 0) return;
    const candidateModel = { connection: evalCandidateKey.slice(0, sep), model: evalCandidateKey.slice(sep + 1) };
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.rollout.create", {
        useId: evalUseId,
        ...(rolloutDeptId ? { departmentId: rolloutDeptId } : {}),
        candidateModel,
        percentage: rolloutPct,
      });
      setStatusNote(t("models.learning.rolloutCreated"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function rollbackRollout(id: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await capability("models.learning.rollout.rollback", { id });
      setStatusNote(t("models.learning.rolloutRolledBack"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  const toggleKind = (kind: LearningDatasetKind) =>
    setDsKinds((prev) => prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind]);

  const deptLabel = (id?: string) => !id ? t("models.learning.allDepartments") : (departments.find((d) => d.id === id)?.displayPath ?? id);

  return <div className="md-learning" role="region" aria-label={t("models.tab.learning")}>
    <p className="ad-message">{t("models.learning.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {statusNote && <p className="md-notice" role="status">{statusNote}</p>}

    {/* 1. Capture Policy Section */}
    <section className="ad-card md-learning-card" aria-label={t("models.learning.policyTitle")}>
      <h2>{t("models.learning.policyTitle")}</h2>
      <p className="md-hint">{defaultNotice || t("models.learning.policyLead")}</p>
      <form className="md-learning-form" onSubmit={(e) => void savePolicy(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.learning.scope")}</span>
            <select value={policyScopeType} onChange={(e) => setPolicyScopeType(e.target.value as "organization" | "department")}>
              <option value="organization">{t("models.learning.scopeOrg")}</option>
              <option value="department">{t("models.learning.scopeDept")}</option>
            </select>
          </label>
          {policyScopeType === "department" && (
            <label className="md-field">
              <span>{t("models.learning.department")}</span>
              <select value={policyDeptId} onChange={(e) => setPolicyDeptId(e.target.value)}>
                <option value="">{t("models.learning.selectDepartment")}</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
              </select>
            </label>
          )}
          <label className="md-field">
            <span>{t("models.learning.app")}</span>
            <input value={policyApp} onChange={(e) => setPolicyApp(e.target.value)} placeholder="*"/>
          </label>
        </div>
        <label className="md-check">
          <input type="checkbox" checked={policyStructure} onChange={(e) => setPolicyStructure(e.target.checked)}/>
          <span>{t("models.learning.structureCapture")}</span>
        </label>
        <label className="md-check">
          <input type="checkbox" checked={policyContent} onChange={(e) => setPolicyContent(e.target.checked)}/>
          <span>{t("models.learning.contentCapture")}</span>
        </label>
        <label className="md-field">
          <span>{t("models.learning.customNotice")}</span>
          <input value={policyNotice} onChange={(e) => setPolicyNotice(e.target.value)} placeholder={t("models.learning.customNoticeHint")}/>
        </label>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || (policyScopeType === "department" && !policyDeptId)}>
            {t("models.learning.savePolicy")}
          </button>
        </div>
      </form>
      {policies.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.learning.scope")}</th><th>{t("models.learning.app")}</th><th>{t("models.learning.structureCaptureShort")}</th><th>{t("models.learning.contentCaptureShort")}</th>
        </tr></thead>
        <tbody>{policies.map((p) => <tr key={`${p.scopeType}:${p.scopeId}:${p.app}`}>
          <td>{p.scopeType === "organization" ? t("models.learning.scopeOrg") : deptLabel(p.scopeId)}</td>
          <td><code>{p.app}</code></td>
          <td>{p.structureCapture ? t("models.learning.on") : t("models.learning.off")}</td>
          <td>{p.contentCapture ? t("models.learning.on") : t("models.learning.off")}</td>
        </tr>)}</tbody>
      </table>}
    </section>

    {/* 2. Dataset Definitions & Releases + Review Queue */}
    <section className="ad-card md-learning-card" aria-label={t("models.learning.datasetsTitle")}>
      <h2>{t("models.learning.datasetsTitle")}</h2>
      <form className="md-learning-form" onSubmit={(e) => void createDataset(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.learning.datasetName")}</span>
            <input value={dsName} onChange={(e) => setDsName(e.target.value)} required/>
          </label>
          <label className="md-field">
            <span>{t("models.learning.datasetDescription")}</span>
            <input value={dsDesc} onChange={(e) => setDsDesc(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.learning.excludedProviders")}</span>
            <input value={dsExcludedProviders} onChange={(e) => setDsExcludedProviders(e.target.value)} placeholder={t("models.learning.excludedProvidersPlaceholder")}/>
          </label>
        </div>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.learning.filterApps")}</span>
            <input value={dsApps} onChange={(e) => setDsApps(e.target.value)} placeholder={t("models.learning.filterAppsPlaceholder")}/>
          </label>
          <label className="md-field">
            <span>{t("models.learning.filterDepartments")}</span>
            <input value={dsDepts} onChange={(e) => setDsDepts(e.target.value)} placeholder={t("models.learning.filterDepartmentsPlaceholder")}/>
          </label>
        </div>
        <fieldset className="md-choices">
          <legend>{t("models.learning.datasetKinds")}</legend>
          {LEARNING_DATASET_KINDS.map((kind) => (
            <label key={kind} className="md-check">
              <input type="checkbox" checked={dsKinds.includes(kind)} onChange={() => toggleKind(kind)}/>
              <span>{t(`models.learning.kind.${kind}`)}</span>
            </label>
          ))}
        </fieldset>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !dsName.trim() || !dsKinds.length}>
            {t("models.learning.createDataset")}
          </button>
        </div>
      </form>

      {datasets.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.name")}</th><th>{t("models.learning.datasetKinds")}</th><th>{t("models.learning.excludedProviders")}</th><th>{t("models.actions")}</th>
        </tr></thead>
        <tbody>{datasets.map((ds) => <tr key={ds.id}>
          <td><strong>{ds.name}</strong>{ds.description && <span className="md-sub">{ds.description}</span>}</td>
          <td><div className="md-chips">{ds.kinds.map((k) => <span key={k} className="md-chip">{k}</span>)}</div></td>
          <td>{ds.excludedProviders.join(", ") || "—"}</td>
          <td><button type="button" className="ad-button" disabled={busy} onClick={() => void buildRelease(ds.id)}>{t("models.learning.buildRelease")}</button></td>
        </tr>)}</tbody>
      </table>}

      <h3>{t("models.learning.releasesTitle")}</h3>
      {releases.length === 0 ? <p className="ad-message">{t("models.learning.noReleases")}</p> : (
        <table className="ad-table md-table">
          <thead><tr>
            <th>{t("models.learning.releaseCol")}</th><th>{t("models.connections.status")}</th><th>{t("models.learning.ontologyVersion")}</th>
            <th>{t("models.learning.samplesSummary")}</th><th>{t("models.actions")}</th>
          </tr></thead>
          <tbody>{releases.map((rel) => <tr key={rel.id}>
            <td><strong>{rel.definitionSnapshot.name} v{rel.releaseNumber}</strong><span className="md-sub">{rel.id}</span></td>
            <td><span className="ad-status">{rel.status}</span></td>
            <td>v{rel.ontologyVersion}</td>
            <td>{t("models.learning.sampleCounts", { approved: rel.stats.approvedSamples, pending: rel.stats.pendingSamples, total: rel.stats.includedCount })}</td>
            <td className="md-row-actions">
              <button type="button" className="ad-button" onClick={() => setSelectedReleaseId(rel.id)}>{t("models.learning.openReviewQueue")}</button>
              {rel.status === "in_review" && rel.stats.approvedSamples > 0 && (
                <button type="button" className="ad-button primary" disabled={busy} onClick={() => void approveRelease(rel.id)}>{t("models.learning.approveRelease")}</button>
              )}
            </td>
          </tr>)}</tbody>
        </table>
      )}

      {selectedReleaseId && <div className="md-review-queue" role="region" aria-label={t("models.learning.reviewQueue")}>
        <h3>{t("models.learning.reviewQueue")}</h3>
        {samples.length === 0 ? <p className="ad-message">{t("models.learning.noSamples")}</p> : (
          <ul className="md-sample-list">{samples.map((sample) => <li key={sample.id} className="ad-card">
            <div className="md-heading">
              <span><strong>{sample.sampleKind}</strong> · <code>{sample.captureMode}</code> · <span className="ad-status">{sample.reviewStatus}</span></span>
              <div className="ad-actions">
                <button type="button" className="ad-button primary" disabled={busy} onClick={() => void reviewSample(selectedReleaseId, sample.id, "approved")}>{t("models.learning.approveSample")}</button>
                <button type="button" className="ad-button" disabled={busy} onClick={() => void reviewSample(selectedReleaseId, sample.id, "rejected")}>{t("models.learning.rejectSample")}</button>
              </div>
            </div>
            <pre className="md-sample-pre">{JSON.stringify(sample.payload, null, 2)}</pre>
          </li>)}</ul>
        )}
      </div>}
    </section>

    {/* 3. Standard Export Packages */}
    <section className="ad-card md-learning-card" aria-label={t("models.learning.exportsTitle")}>
      <h2>{t("models.learning.exportsTitle")}</h2>
      <form className="md-learning-form" onSubmit={(e) => void runExport(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.learning.releaseCol")}</span>
            <select value={exportReleaseId} onChange={(e) => setExportReleaseId(e.target.value)}>
              <option value="">{t("models.learning.selectRelease")}</option>
              {releases.filter((r) => r.status === "approved" || r.status === "exported").map((r) => (
                <option key={r.id} value={r.id}>{r.definitionSnapshot.name} v{r.releaseNumber}</option>
              ))}
            </select>
          </label>
          <label className="md-field">
            <span>{t("models.learning.exportFormat")}</span>
            <select value={exportFormat} onChange={(e) => setExportFormat(e.target.value as LearningExportFormat)}>
              {LEARNING_EXPORT_FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </label>
          <label className="md-field">
            <span>{t("models.learning.exportTarget")}</span>
            <select value={exportTarget} onChange={(e) => setExportTarget(e.target.value as LearningExportTarget)}>
              {LEARNING_EXPORT_TARGETS.map((tgt) => <option key={tgt} value={tgt}>{tgt}</option>)}
            </select>
          </label>
          {(exportTarget === "s3" || exportTarget === "huggingface") && (
            <label className="md-field">
              <span>{exportTarget === "huggingface" ? t("models.learning.exportHfRepo") : t("models.learning.exportS3Prefix")}</span>
              <input value={exportRepoOrPrefix} onChange={(e) => setExportRepoOrPrefix(e.target.value)}/>
            </label>
          )}
          {exportTarget === "provider_api" && (
            <label className="md-field">
              <span>{t("models.learning.exportConnection")}</span>
              <select value={exportConnectionId} onChange={(e) => setExportConnectionId(e.target.value)}>
                <option value="">{t("models.learning.selectConnection")}</option>
                {connections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.preset})</option>)}
              </select>
            </label>
          )}
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !exportReleaseId || (exportTarget === "provider_api" && !exportConnectionId)}>{t("models.learning.startExport")}</button>
        </div>
      </form>
      {exportsList.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.learning.exportTarget")}</th><th>{t("models.learning.exportFormat")}</th><th>{t("models.connections.status")}</th><th>{t("models.actions")}</th>
        </tr></thead>
        <tbody>{exportsList.map((exp) => <tr key={exp.id}>
          <td>{exp.target}{exp.deliveryLocation && <span className="md-sub">{exp.deliveryLocation}</span>}</td>
          <td><code>{exp.format}</code></td>
          <td><span className="ad-status">{exp.status}</span></td>
          <td>{exp.downloadUrl ? <a className="ad-button" href={exp.downloadUrl}>{t("models.learning.downloadPackage")}</a> : "—"}</td>
        </tr>)}</tbody>
      </table>}
    </section>

    {/* 4. Side-by-Side Model Evaluation & Gradual Rollout */}
    <section className="ad-card md-learning-card" aria-label={t("models.learning.evalRolloutTitle")}>
      <h2>{t("models.learning.evalRolloutTitle")}</h2>
      <form className="md-learning-form" onSubmit={(e) => void runEvaluation(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.learning.evalName")}</span>
            <input value={evalName} onChange={(e) => setEvalName(e.target.value)} placeholder={t("models.learning.evalNamePlaceholder")}/>
          </label>
          <label className="md-field">
            <span>{t("models.learning.releaseCol")}</span>
            <select value={evalReleaseId} onChange={(e) => setEvalReleaseId(e.target.value)}>
              <option value="">{t("models.learning.selectRelease")}</option>
              {releases.map((r) => <option key={r.id} value={r.id}>{r.definitionSnapshot.name} v{r.releaseNumber}</option>)}
            </select>
          </label>
          <label className="md-field">
            <span>{t("models.learning.useId")}</span>
            <select value={evalUseId} onChange={(e) => setEvalUseId(e.target.value)}>
              <option value="">{t("models.learning.selectUse")}</option>
              {uses.map((u) => <option key={u.id} value={u.id}>{u.label} ({u.id})</option>)}
            </select>
          </label>
          <label className="md-field">
            <span>{t("models.learning.candidateModel")}</span>
            <select value={evalCandidateKey} onChange={(e) => setEvalCandidateKey(e.target.value)}>
              <option value="">{t("models.learning.selectModel")}</option>
              {models.map((m) => <option key={`${m.connection}/${m.model}`} value={`${m.connection}/${m.model}`}>{m.connectionName} / {m.name}</option>)}
            </select>
          </label>
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !evalReleaseId || !evalUseId || !evalCandidateKey}>{t("models.learning.runEval")}</button>
        </div>
      </form>

      {evaluations.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.name")}</th><th>{t("models.learning.useId")}</th><th>{t("models.learning.evalMetrics")}</th><th>{t("models.connections.status")}</th>
        </tr></thead>
        <tbody>{evaluations.map((ev) => <tr key={ev.id}>
          <td><strong>{ev.name}</strong><span className="md-sub">{ev.candidateModel.model} vs {ev.baselineModel.model}</span></td>
          <td><code>{ev.useId}</code></td>
          <td>{ev.metrics ? t("models.learning.evalSummary", {
            candScore: Math.round(ev.metrics.candidateAvgScore * 100),
            baseScore: Math.round(ev.metrics.baselineAvgScore * 100),
            wins: ev.metrics.candidateWins,
            total: ev.metrics.totalItems,
          }) : "—"}</td>
          <td><span className="ad-status">{ev.status}</span></td>
        </tr>)}</tbody>
      </table>}

      <h3>{t("models.learning.rolloutsTitle")}</h3>
      <form className="md-learning-form" onSubmit={(e) => void createRollout(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.learning.department")}</span>
            <select value={rolloutDeptId} onChange={(e) => setRolloutDeptId(e.target.value)}>
              <option value="">{t("models.learning.allDepartments")}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
            </select>
          </label>
          <label className="md-field">
            <span>{t("models.learning.rolloutPercentage")}</span>
            <input type="number" min={0} max={100} value={rolloutPct} onChange={(e) => setRolloutPct(Number(e.target.value))}/>
          </label>
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !evalUseId || !evalCandidateKey}>{t("models.learning.createRollout")}</button>
        </div>
      </form>

      {rollouts.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.learning.useId")}</th><th>{t("models.learning.department")}</th><th>{t("models.learning.candidateModel")}</th>
          <th>{t("models.learning.rolloutPercentage")}</th><th>{t("models.connections.status")}</th><th>{t("models.actions")}</th>
        </tr></thead>
        <tbody>{rollouts.map((r) => <tr key={r.id}>
          <td><code>{r.useId}</code></td>
          <td>{deptLabel(r.departmentId)}</td>
          <td>{r.candidateModel.connection}/{r.candidateModel.model}</td>
          <td>{r.percentage}%</td>
          <td><span className="ad-status">{r.status}</span></td>
          <td>{r.status === "active" && <button type="button" className="ad-button" disabled={busy} onClick={() => void rollbackRollout(r.id)}>{t("models.learning.rollback")}</button>}</td>
        </tr>)}</tbody>
      </table>}
    </section>

    {/* 5. Erasure Notices */}
    <section className="ad-card md-learning-card" aria-label={t("models.learning.erasuresTitle")}>
      <h2>{t("models.learning.erasuresTitle")}</h2>
      {erasures.length === 0 ? <p className="ad-message">{t("models.learning.noErasures")}</p> : (
        <ul className="md-sample-list">{erasures.map((er) => <li key={er.id} className="ad-card">
          <strong>{er.userId}</strong>
          <p>{er.adminNotice}</p>
        </li>)}</ul>
      )}
    </section>
  </div>;
}
