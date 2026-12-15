import { displayMoney } from "@open-workspace/client-core/localization";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { capability, useFeedbackCapabilityReady } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type {
  AiReleaseRecord, ConfigDiffEntry, ReleaseReplayRecord, ReleaseRolloutMode, ReleaseRolloutRecord, TrainedAssetSummary,
} from "@open-workspace/core/process-ops";

interface DeptSummary { id: string; name: string; displayPath?: string }
interface ModelEntry { connection: string; connectionName: string; model: string; name: string; enabled: boolean }

export default function ReleasesTab({ canManageLearning = true }: { canManageLearning?: boolean } = {}) {
  const t = useT();
  const [releases, setReleases] = useState<AiReleaseRecord[]>([]);
  const [replays, setReplays] = useState<ReleaseReplayRecord[]>([]);
  const [rollouts, setRollouts] = useState<ReleaseRolloutRecord[]>([]);
  const [assets, setAssets] = useState<TrainedAssetSummary[]>([]);
  const [departments, setDepartments] = useState<DeptSummary[]>([]);
  const [models, setModels] = useState<ModelEntry[]>([]);

  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");

  // Propose form
  const [relName, setRelName] = useState("");
  const [relDesc, setRelDesc] = useState("");
  const [relChatModelKey, setRelChatModelKey] = useState("");
  const [promptKey, setPromptKey] = useState("");
  const [promptValue, setPromptValue] = useState("");

  // Diff form
  const [diffBaseId, setDiffBaseId] = useState("");
  const [diffCandId, setDiffCandId] = useState("");
  const [diffEntries, setDiffEntries] = useState<ConfigDiffEntry[] | null>(null);

  // Rollout form — all 6 M.2 process metrics & all 6 K.9 attention guardrails
  const [rolloutReleaseId, setRolloutReleaseId] = useState("");
  const [rolloutMode, setRolloutMode] = useState<ReleaseRolloutMode>("department");
  const [rolloutDeptId, setRolloutDeptId] = useState("");
  const [guardrailSlug, setGuardrailSlug] = useState("expense-claim");
  const [guardrailMinYield, setGuardrailMinYield] = useState("0.85");
  const [guardrailMaxCycleMs, setGuardrailMaxCycleMs] = useState("");
  const [guardrailMaxOverdue, setGuardrailMaxOverdue] = useState("");
  const [guardrailMaxCostUsd, setGuardrailMaxCostUsd] = useState("");
  const [guardrailMinSat, setGuardrailMinSat] = useState("");
  const [guardrailMinThroughput, setGuardrailMinThroughput] = useState("");
  const [guardrailMaxP0, setGuardrailMaxP0] = useState("");
  const [guardrailMaxDiscard, setGuardrailMaxDiscard] = useState("");
  const [guardrailMaxDecisionMs, setGuardrailMaxDecisionMs] = useState("");
  const [guardrailMinCardConfirm, setGuardrailMinCardConfirm] = useState("");
  const [guardrailMaxEscalation, setGuardrailMaxEscalation] = useState("");
  const [guardrailMinDetailOpen, setGuardrailMinDetailOpen] = useState("");
  const [guardrailMaxBadFeedbackPct, setGuardrailMaxBadFeedbackPct] = useState("");
  const [abEvalNote, setAbEvalNote] = useState("");
  const feedbackRequestReady = useFeedbackCapabilityReady(capability("copilot.feedbackRequest.create"));
  const canStartRolloutFeedback = canManageLearning && feedbackRequestReady;
  const [rolloutFeedbackOffer, setRolloutFeedbackOffer] = useState<{
    releaseId: string;
    releaseName: string;
    departmentIds: string[];
  } | null>(null);

  // Trained asset form
  const [assetName, setAssetName] = useState("");
  const [assetBaseModel, setAssetBaseModel] = useState("Qwen2.5-7B-Instruct");
  const [assetLicense, setAssetLicense] = useState("Apache-2.0");
  const [assetSensitivity, setAssetSensitivity] = useState("restricted-model-weights");
  const [assetEncryptedRef, setAssetEncryptedRef] = useState("enc://models/specialist-v1");

  const loadAll = useCallback(async () => {
    try {
      const [relRes, assetRes, deptRes, modRes] = await Promise.all([
        callCapability<{ releases: AiReleaseRecord[]; replays: ReleaseReplayRecord[]; rollouts: ReleaseRolloutRecord[] }>("models.release.list", {}),
        callCapability<{ assets: TrainedAssetSummary[] }>("models.asset.list", {}).catch(() => ({ assets: [] as TrainedAssetSummary[] })),
        callCapability<{ departments: DeptSummary[] }>("organization.department.list", {}).catch(() => ({ departments: [] as DeptSummary[] })),
        callCapability<ModelEntry[]>("models.model.list", {}).catch(() => [] as ModelEntry[]),
      ]);
      setReleases(relRes.releases ?? []);
      setReplays(relRes.replays ?? []);
      setRollouts(relRes.rollouts ?? []);
      setAssets(assetRes.assets ?? []);
      setDepartments(deptRes.departments ?? []);
      setModels(Array.isArray(modRes) ? modRes.filter((m) => m.enabled) : []);
      setFailure("");
    } catch (err) {
      setFailure(errorText(err));
    }
  }, []);

  useEffect(() => {
    void loadAll();
    try {
      const pendingNotice = sessionStorage.getItem("ow.models.releasesNotice");
      if (pendingNotice) {
        sessionStorage.removeItem("ow.models.releasesNotice");
        setStatusNote(pendingNotice);
      }
    } catch {
      // Ignore storage read errors.
    }
  }, [loadAll]);

  const formatUsd = (amount: number) =>
    displayMoney(amount, "USD", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

  async function proposeRelease(event: FormEvent) {
    event.preventDefault();
    if (!relName.trim()) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const changes: Record<string, unknown> = {};
      if (relChatModelKey) {
        const sep = relChatModelKey.indexOf("/");
        if (sep > 0) {
          changes.roles = { chat: { model: { connection: relChatModelKey.slice(0, sep), model: relChatModelKey.slice(sep + 1) } } };
        }
      }
      if (promptKey.trim() && promptValue.trim()) {
        changes.prompts = { [promptKey.trim()]: promptValue.trim() };
      }
      const res = await callCapability<{ release: AiReleaseRecord }>("models.release.propose", {
        name: relName.trim(),
        ...(relDesc.trim() ? { description: relDesc.trim() } : {}),
        ...(Object.keys(changes).length ? { changes } : {}),
      });
      setRelName(""); setRelDesc(""); setPromptKey(""); setPromptValue("");
      setStatusNote(t("models.releases.proposed", { version: res.release.versionNumber }));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function previewReplay(releaseId: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<{
        budgetEstimateUsd: number;
        replayBudgetLimitUsd?: number;
        replayBudgetSpentUsd?: number;
        replayBudgetRemainingUsd?: number;
        wouldExceedReplayBudget?: boolean;
        caseCount: number;
        capturedCasesCount: number;
        simulatedCasesCount: number;
      }>(
        "models.release.replay",
        { releaseId, previewOnly: true },
      );
      const baseNote = t("models.releases.budgetPreview", {
        cost: formatUsd(res.budgetEstimateUsd),
        total: res.caseCount,
        captured: res.capturedCasesCount,
        simulated: res.simulatedCasesCount,
      });
      const capNote = res.replayBudgetLimitUsd !== undefined
        ? ` ${t("models.releases.replayBudgetCapNote", {
            spent: formatUsd(res.replayBudgetSpentUsd ?? 0),
            limit: formatUsd(res.replayBudgetLimitUsd),
            remaining: formatUsd(res.replayBudgetRemainingUsd ?? 0),
          })}`
        : "";
      setStatusNote(`${baseNote}${capNote}`);
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function runReplay(releaseId: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId });
      const rp = res.replay;
      setStatusNote(rp.passed
        ? t("models.releases.replayPassed", {
            acc: Math.round(rp.scores.overallCandidateAccuracy * 100),
            intercepted: rp.scores.interceptedSideEffects,
          })
        : t("models.releases.replayFailed", { failed: rp.failingCases.length }));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function compareReleases(event: FormEvent) {
    event.preventDefault();
    if (!diffBaseId || !diffCandId) return;
    setBusy(true); setFailure("");
    try {
      const res = await callCapability<{ changes: ConfigDiffEntry[] }>("models.release.diff", { baselineId: diffBaseId, candidateId: diffCandId });
      setDiffEntries(res.changes);
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function startRollout(event: FormEvent) {
    event.preventDefault();
    if (!rolloutReleaseId) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const parsedBadFeedbackPct = guardrailMaxBadFeedbackPct.trim() ? Number(guardrailMaxBadFeedbackPct) : Number.NaN;
      const res = await callCapability<{
        rollout: ReleaseRolloutRecord;
        release: AiReleaseRecord;
        feedbackRequestOffer?: { eligible: boolean; targetKind: string; targetId: string; targetDepartments: string[] };
      }>("models.release.rollout", {
        releaseId: rolloutReleaseId,
        mode: rolloutMode,
        ...(rolloutMode === "department" && rolloutDeptId ? { departmentIds: [rolloutDeptId] } : {}),
        guardrails: {
          ...(guardrailSlug.trim() ? { processSlug: guardrailSlug.trim() } : {}),
          ...(guardrailMinYield.trim() ? { minFirstPassYield: Number(guardrailMinYield) } : {}),
          ...(guardrailMaxCycleMs.trim() ? { maxCycleTimeMs: Math.round(Number(guardrailMaxCycleMs)) } : {}),
          ...(guardrailMaxOverdue.trim() ? { maxOverdueShare: Number(guardrailMaxOverdue) } : {}),
          ...(guardrailMaxCostUsd.trim() ? { maxCostPerCaseUsd: Number(guardrailMaxCostUsd) } : {}),
          ...(guardrailMinSat.trim() ? { minSatisfactionScore: Number(guardrailMinSat) } : {}),
          ...(guardrailMinThroughput.trim() ? { minCasesPerPersonPerWeek: Number(guardrailMinThroughput) } : {}),
          ...(guardrailMaxP0.trim() ? { maxAttentionP0PerPersonPerDay: Number(guardrailMaxP0) } : {}),
          ...(guardrailMaxDiscard.trim() ? { maxDiscardRate: Number(guardrailMaxDiscard) } : {}),
          ...(guardrailMaxDecisionMs.trim() ? { maxTimeToDecisionMs: Math.round(Number(guardrailMaxDecisionMs)) } : {}),
          ...(guardrailMinCardConfirm.trim() ? { minCardConfirmRate: Number(guardrailMinCardConfirm) } : {}),
          ...(guardrailMaxEscalation.trim() ? { maxEscalationRate: Number(guardrailMaxEscalation) } : {}),
          ...(guardrailMinDetailOpen.trim() ? { minDetailOpenRate: Number(guardrailMinDetailOpen) } : {}),
          ...(Number.isFinite(parsedBadFeedbackPct)
            ? { maxBadFeedbackRate: Math.min(1, Math.max(0, parsedBadFeedbackPct / 100)) }
            : {}),
        },
      });
      const offerDepartments = res.feedbackRequestOffer?.targetDepartments ?? res.rollout.departmentIds;
      if (res.feedbackRequestOffer?.eligible && offerDepartments.length > 0) {
        setRolloutFeedbackOffer({
          releaseId: res.release.id,
          releaseName: res.release.name,
          departmentIds: offerDepartments,
        });
      } else {
        setRolloutFeedbackOffer(null);
      }
      setStatusNote(t("models.releases.rolloutStarted"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function startRolloutFeedbackRequest(releaseId: string, releaseName: string, departmentIds: string[]) {
    if (!canStartRolloutFeedback || departmentIds.length === 0) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await callCapability("copilot.feedbackRequest.create", {
        askerLabel: t("models.releases.feedbackDefaultAsker"),
        targetKind: "release_rollout",
        targetId: releaseId,
        targetLabel: releaseName,
        targetDepartments: departmentIds,
        endsAt: Date.now() + 7 * 86_400_000,
        maxPerPerson: 3,
      });
      setRolloutFeedbackOffer(null);
      setStatusNote(t("models.releases.feedbackRequestStarted"));
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function checkGuardrails() {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<{ breached: number }>("models.release.guardrails.check", {});
      setStatusNote(res.breached > 0
        ? t("models.releases.guardrailsBreached", { count: res.breached })
        : t("models.releases.guardrailsOk"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function evaluateAb(rolloutId: string) {
    setBusy(true); setFailure(""); setAbEvalNote("");
    try {
      const res = await callCapability<{ readyToCallWinner: boolean; winner: string; reason: string }>("models.release.ab.evaluate", { rolloutId });
      setAbEvalNote(`${res.winner}: ${res.reason}`);
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function promoteRelease(releaseId: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await callCapability("models.release.promote", { releaseId });
      setStatusNote(t("models.releases.promoted"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function rollbackRelease(releaseId: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await callCapability("models.release.rollback", { releaseId });
      setStatusNote(t("models.releases.rolledBack"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function registerAsset(event: FormEvent) {
    event.preventDefault();
    if (!assetName.trim()) return;
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await callCapability("models.asset.register", {
        name: assetName.trim(),
        baseModel: assetBaseModel.trim(),
        baseLicense: assetLicense.trim(),
        sensitivityLabelId: assetSensitivity.trim(),
        encryptedRef: assetEncryptedRef.trim(),
      });
      setAssetName("");
      setStatusNote(t("models.releases.assetRegistered"));
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function assetAction(id: string, act: "evaluate" | "promote" | "retire") {
    setBusy(true); setFailure("");
    try {
      await callCapability(`models.asset.${act}`, act === "evaluate" ? { id, passed: true } : { id });
      await loadAll();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  const latestFailedReplay = replays.find((r) => !r.passed && r.failingCases.length > 0);

  return <div className="md-learning" role="region" aria-label={t("models.tab.releases")}>
    <p className="ad-message">{t("models.releases.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {statusNote && <p className="md-notice" role="status">{statusNote}</p>}
    {abEvalNote && <p className="md-notice" role="status">{abEvalNote}</p>}

    {/* 1. Propose Release */}
    <section className="ad-card md-learning-card" aria-label={t("models.releases.proposeTitle")}>
      <h2>{t("models.releases.proposeTitle")}</h2>
      <form className="md-learning-form" onSubmit={(e) => void proposeRelease(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.name")}</span>
            <input value={relName} onChange={(e) => setRelName(e.target.value)} placeholder={t("models.releases.namePlaceholder")} required/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.description")}</span>
            <input value={relDesc} onChange={(e) => setRelDesc(e.target.value)} placeholder={t("models.releases.descriptionPlaceholder")}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.roleOverride")}</span>
            <SelectControl value={relChatModelKey} onChange={(e) => setRelChatModelKey(e.target.value)}>
              <option value="">{t("models.releases.keepCurrent")}</option>
              {models.map((m) => <option key={`${m.connection}/${m.model}`} value={`${m.connection}/${m.model}`}>{m.connectionName} / {m.name}</option>)}
            </SelectControl>
          </label>
        </div>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.promptKey")}</span>
            <input value={promptKey} onChange={(e) => setPromptKey(e.target.value)} placeholder={t("models.releases.processSlugPlaceholder")}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.promptValue")}</span>
            <input value={promptValue} onChange={(e) => setPromptValue(e.target.value)}/>
          </label>
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !relName.trim()}>{t("models.releases.propose")}</button>
        </div>
      </form>
    </section>

    {/* 2. Releases Table & Sandbox Replay Gate */}
    <section className="ad-card md-learning-card" aria-label={t("models.releases.listTitle")}>
      <h2>{t("models.releases.listTitle")}</h2>
      {releases.length === 0 ? <p className="ad-message">{t("models.releases.none")}</p> : (
        <table className="ad-table md-table">
          <thead><tr>
            <th>{t("models.releases.version")}</th>
            <th>{t("models.name")}</th>
            <th>{t("models.releases.status")}</th>
            <th>{t("models.releases.replayScore")}</th>
            <th>{t("models.actions")}</th>
          </tr></thead>
          <tbody>{releases.map((rel) => {
            const rp = replays.find((item) => item.releaseId === rel.id);
            return <tr key={rel.id} data-release-status={rel.status}>
              <td>v{rel.versionNumber}</td>
              <td><strong>{rel.name}</strong>{rel.description && <span className="md-sub">{rel.description}</span>}</td>
              <td><span className="ad-status">{rel.status}</span></td>
              <td>{rp
                ? t(rp.passed ? "models.releases.replayPassedSummary" : "models.releases.replayFailedSummary", {
                    acc: Math.round(rp.scores.overallCandidateAccuracy * 100),
                    count: rp.caseCount,
                  })
                : "—"}</td>
              <td className="md-row-actions">
                <button type="button" className="ad-button" disabled={busy} onClick={() => void previewReplay(rel.id)}>{t("models.releases.previewReplay")}</button>
                <button type="button" className="ad-button" disabled={busy} onClick={() => void runReplay(rel.id)}>{t("models.releases.runReplay")}</button>
                {(rel.status === "replay_passed" || rel.status === "rolling_out") && (
                  <button type="button" className="ad-button primary" disabled={busy} onClick={() => void promoteRelease(rel.id)}>{t("models.releases.promote")}</button>
                )}
                {(rel.status === "active" || rel.status === "rolling_out") && (
                  <button type="button" className="ad-button" disabled={busy} onClick={() => void rollbackRelease(rel.id)}>{t("models.releases.rollback")}</button>
                )}
              </td>
            </tr>;
          })}</tbody>
        </table>
      )}

      {latestFailedReplay && (
        <div role="region" aria-label={t("models.releases.failingCases")}>
          <h3>{t("models.releases.failingCases")}</h3>
          <ul className="md-sample-list">{latestFailedReplay.failingCases.slice(0, 5).map((fc) => (
            <li key={fc.caseId} className="ad-card">
              <strong>{fc.caseId} ({fc.processSlug})</strong>
              <span className="md-sub">{fc.reason}</span>
              <pre className="md-sample-pre">{fc.diff}</pre>
            </li>
          ))}</ul>
        </div>
      )}
    </section>

    {/* 3. Diff Releases */}
    <section className="ad-card md-learning-card" aria-label={t("models.releases.diffTitle")}>
      <h2>{t("models.releases.diffTitle")}</h2>
      <form className="md-learning-form" onSubmit={(e) => void compareReleases(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.baseline")}</span>
            <SelectControl value={diffBaseId} onChange={(e) => setDiffBaseId(e.target.value)}>
              <option value="">—</option>
              {releases.map((r) => <option key={r.id} value={r.id}>v{r.versionNumber} · {r.name}</option>)}
            </SelectControl>
          </label>
          <label className="md-field">
            <span>{t("models.releases.candidate")}</span>
            <SelectControl value={diffCandId} onChange={(e) => setDiffCandId(e.target.value)}>
              <option value="">—</option>
              {releases.map((r) => <option key={r.id} value={r.id}>v{r.versionNumber} · {r.name}</option>)}
            </SelectControl>
          </label>
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button" disabled={busy || !diffBaseId || !diffCandId}>{t("models.releases.compare")}</button>
        </div>
      </form>
      {diffEntries !== null && (diffEntries.length === 0 ? <p className="ad-message">{t("models.releases.noDiff")}</p> : (
        <pre className="md-sample-pre">{JSON.stringify(diffEntries, null, 2)}</pre>
      ))}
    </section>

    {/* 4. Department Rollout w/ Guardrails & Advanced A/B */}
    <section className="ad-card md-learning-card" aria-label={t("models.releases.rolloutTitle")}>
      <div className="md-heading">
        <h2>{t("models.releases.rolloutTitle")}</h2>
        <button type="button" className="ad-button" disabled={busy} onClick={() => void checkGuardrails()}>{t("models.releases.checkGuardrails")}</button>
      </div>
      <p className="md-hint">{t("models.releases.smallOrgProcessNote")}</p>
      <form className="md-learning-form" onSubmit={(e) => void startRollout(e)}>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.selectRelease")}</span>
            <SelectControl value={rolloutReleaseId} onChange={(e) => setRolloutReleaseId(e.target.value)}>
              <option value="">—</option>
              {releases.filter((r) => r.status === "replay_passed" || r.status === "rolling_out").map((r) => (
                <option key={r.id} value={r.id}>v{r.versionNumber} · {r.name}</option>
              ))}
            </SelectControl>
          </label>
          <label className="md-field">
            <span>{t("models.releases.mode")}</span>
            <SelectControl value={rolloutMode} onChange={(e) => setRolloutMode(e.target.value as ReleaseRolloutMode)}>
              <option value="department">{t("models.releases.modeDept")}</option>
              <option value="ab">{t("models.releases.modeAb")}</option>
            </SelectControl>
          </label>
          {rolloutMode === "department" && (
            <label className="md-field">
              <span>{t("models.learning.department")}</span>
              <SelectControl value={rolloutDeptId} onChange={(e) => setRolloutDeptId(e.target.value)}>
                <option value="">{t("models.learning.selectDepartment")}</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>)}
              </SelectControl>
            </label>
          )}
        </div>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.processSlug")}</span>
            <input value={guardrailSlug} onChange={(e) => setGuardrailSlug(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.minYield")}</span>
            <input type="number" step="0.01" min="0" max="1" value={guardrailMinYield} onChange={(e) => setGuardrailMinYield(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.maxCycleMs")}</span>
            <input type="number" step="100" min="1" value={guardrailMaxCycleMs} onChange={(e) => setGuardrailMaxCycleMs(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.maxOverdue")}</span>
            <input type="number" step="0.01" min="0" max="1" value={guardrailMaxOverdue} onChange={(e) => setGuardrailMaxOverdue(e.target.value)}/>
          </label>
        </div>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.maxCostPerCase")}</span>
            <input type="number" step="0.001" min="0" value={guardrailMaxCostUsd} onChange={(e) => setGuardrailMaxCostUsd(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.minSatisfaction")}</span>
            <input type="number" step="0.1" min="0" max="5" value={guardrailMinSat} onChange={(e) => setGuardrailMinSat(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.minCasesPerPersonWeek")}</span>
            <input type="number" step="0.1" min="0" value={guardrailMinThroughput} onChange={(e) => setGuardrailMinThroughput(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.maxAttentionP0")}</span>
            <input type="number" step="0.1" min="0" value={guardrailMaxP0} onChange={(e) => setGuardrailMaxP0(e.target.value)}/>
          </label>
        </div>
        <div className="md-fields">
          <label className="md-field">
            <span>{t("models.releases.maxDiscardRate")}</span>
            <input type="number" step="0.01" min="0" max="1" value={guardrailMaxDiscard} onChange={(e) => setGuardrailMaxDiscard(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.maxTimeToDecisionMs")}</span>
            <input type="number" step="1000" min="1" value={guardrailMaxDecisionMs} onChange={(e) => setGuardrailMaxDecisionMs(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.minCardConfirmRate")}</span>
            <input type="number" step="0.01" min="0" max="1" value={guardrailMinCardConfirm} onChange={(e) => setGuardrailMinCardConfirm(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.maxEscalationRate")}</span>
            <input type="number" step="0.01" min="0" max="1" value={guardrailMaxEscalation} onChange={(e) => setGuardrailMaxEscalation(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.minDetailOpenRate")}</span>
            <input type="number" step="0.01" min="0" max="1" value={guardrailMinDetailOpen} onChange={(e) => setGuardrailMinDetailOpen(e.target.value)}/>
          </label>
          <label className="md-field">
            <span>{t("models.releases.maxBadFeedbackRate")}</span>
            <input
              type="number"
              step="1"
              min="0"
              max="100"
              value={guardrailMaxBadFeedbackPct}
              placeholder={t("models.releases.maxBadFeedbackPlaceholder")}
              data-testid="rollout-max-bad-feedback-rate"
              onChange={(e) => setGuardrailMaxBadFeedbackPct(e.target.value)}
            />
          </label>
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !rolloutReleaseId || (rolloutMode === "department" && !rolloutDeptId)}>
            {t("models.releases.startRollout")}
          </button>
        </div>
      </form>
      {rolloutFeedbackOffer && rolloutFeedbackOffer.departmentIds.length > 0 && canStartRolloutFeedback && (
        <div className="md-notice md-offer" role="region" aria-label={t("models.releases.feedbackOfferTitle")} data-testid="rollout-feedback-offer">
          <p>{t("models.releases.feedbackOfferLead", { release: rolloutFeedbackOffer.releaseName })}</p>
          <button
            type="button"
            className="ad-button primary"
            disabled={busy}
            data-testid="rollout-start-feedback-request"
            onClick={() => void startRolloutFeedbackRequest(
              rolloutFeedbackOffer.releaseId,
              rolloutFeedbackOffer.releaseName,
              rolloutFeedbackOffer.departmentIds,
            )}
          >
            {t("models.releases.startFeedbackRequest")}
          </button>
        </div>
      )}
      {rollouts.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.releases.mode")}</th><th>{t("models.releases.status")}</th><th>{t("models.learning.department")}</th><th>{t("models.actions")}</th>
        </tr></thead>
        <tbody>{rollouts.map((r) => <tr key={r.id}>
          <td><code>{r.mode}</code></td>
          <td><span className="ad-status">{r.status}</span>{r.breachReason && <span className="md-sub">{r.breachReason}</span>}</td>
          <td>{r.departmentIds.join(", ") || (r.abConfig ? t("models.releases.abMinSamplePerArm", { count: r.abConfig.minSampleSizePerArm }) : "—")}</td>
          <td className="md-row-actions">
            {r.mode === "ab" && <button type="button" className="ad-button" disabled={busy} onClick={() => void evaluateAb(r.id)}>{t("models.releases.evaluateAb")}</button>}
            {r.status === "active" && r.departmentIds.length > 0 && canStartRolloutFeedback && (
              <button
                type="button"
                className="ad-button"
                disabled={busy}
                data-testid="rollout-row-feedback-request"
                onClick={() => {
                  const rel = releases.find((item) => item.id === r.releaseId);
                  void startRolloutFeedbackRequest(r.releaseId, rel?.name ?? r.releaseId, r.departmentIds);
                }}
              >
                {t("models.releases.startFeedbackRequest")}
              </button>
            )}
            {r.status === "active" && <button type="button" className="ad-button" disabled={busy} onClick={() => void rollbackRelease(r.releaseId)}>{t("models.releases.rollback")}</button>}
          </td>
        </tr>)}</tbody>
      </table>}
    </section>

    {/* 5. Trained Specialist Model Assets (L.7) */}
    <section className="ad-card md-learning-card" aria-label={t("models.releases.assetsTitle")}>
      <h2>{t("models.releases.assetsTitle")}</h2>
      <form className="md-learning-form" onSubmit={(e) => void registerAsset(e)}>
        <div className="md-fields">
          <label className="md-field"><span>{t("models.releases.assetName")}</span><input value={assetName} onChange={(e) => setAssetName(e.target.value)} required/></label>
          <label className="md-field"><span>{t("models.releases.assetBaseModel")}</span><input value={assetBaseModel} onChange={(e) => setAssetBaseModel(e.target.value)} required/></label>
          <label className="md-field"><span>{t("models.releases.assetLicense")}</span><input value={assetLicense} onChange={(e) => setAssetLicense(e.target.value)} required/></label>
        </div>
        <div className="md-fields">
          <label className="md-field"><span>{t("models.releases.assetSensitivity")}</span><input value={assetSensitivity} onChange={(e) => setAssetSensitivity(e.target.value)} required/></label>
          <label className="md-field"><span>{t("models.releases.assetEncryptedRef")}</span><input value={assetEncryptedRef} onChange={(e) => setAssetEncryptedRef(e.target.value)} required/></label>
        </div>
        <div className="ad-actions">
          <button type="submit" className="ad-button primary" disabled={busy || !assetName.trim()}>{t("models.releases.registerAsset")}</button>
        </div>
      </form>
      {assets.length > 0 && <table className="ad-table md-table">
        <thead><tr>
          <th>{t("models.name")}</th><th>{t("models.releases.assetBaseModel")}</th><th>{t("models.releases.assetLicense")}</th><th>{t("models.releases.status")}</th><th>{t("models.actions")}</th>
        </tr></thead>
        <tbody>{assets.map((a) => <tr key={a.id}>
          <td><strong>{a.name}</strong><span className="md-sub">{a.sensitivityLabelId}</span></td>
          <td>{a.baseModel}</td>
          <td><code>{a.baseLicense}</code></td>
          <td><span className="ad-status">{a.status}</span></td>
          <td className="md-row-actions">
            {a.status === "registered" && <button type="button" className="ad-button" disabled={busy} onClick={() => void assetAction(a.id, "evaluate")}>{t("models.releases.assetEvaluate")}</button>}
            {a.status === "evaluated" && <button type="button" className="ad-button primary" disabled={busy} onClick={() => void assetAction(a.id, "promote")}>{t("models.releases.assetPromote")}</button>}
            {a.status !== "retired" && <button type="button" className="ad-button" disabled={busy} onClick={() => void assetAction(a.id, "retire")}>{t("models.releases.assetRetire")}</button>}
          </td>
        </tr>)}</tbody>
      </table>}
    </section>
  </div>;
}
