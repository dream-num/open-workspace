import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  capability,
  useFeedbackCapabilityReady,
} from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  feedbackEvalCandidateStates,
  feedbackRequestTargetKinds,
  type FeedbackEvalCandidate,
  type FeedbackEvalCandidateState,
  type FeedbackRequest,
  type FeedbackRequestTargetKind,
  type FeedbackStats,
  type FeedbackStatsBucket,
} from "@open-workspace/core/ai-feedback";

interface DeptSummary {
  id: string;
  name: string;
  displayPath?: string;
}

interface GroupSummary {
  id: string;
  name: string;
}

const DAY_MS = 86_400_000;

function defaultEndDateInput(): string {
  const date = new Date(Date.now() + 7 * DAY_MS);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Parses a YYYY-MM-DD `<input type="date">` value as local end-of-day (23:59:59.999) to avoid UTC day shifts. */
function parseLocalEndOfDay(dateInput: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateInput.trim());
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const localEnd = new Date(year, month - 1, day, 23, 59, 59, 999);
  if (localEnd.getFullYear() !== year || localEnd.getMonth() !== month - 1 || localEnd.getDate() !== day) {
    return Number.NaN;
  }
  return localEnd.getTime();
}

function StatsBucketTable({
  title,
  buckets,
  emptyLabel,
  dimension,
}: {
  title: string;
  buckets: readonly FeedbackStatsBucket[];
  emptyLabel: string;
  dimension: string;
}) {
  const t = useT();
  return (
    <div className="md-fb-breakdown" data-testid={`learning-feedback-by-${dimension}`}>
      <h3>{title}</h3>
      {buckets.length === 0 ? (
        <p className="md-hint">{emptyLabel}</p>
      ) : (
        <table className="ad-table ad-records md-table">
          <thead>
            <tr>
              <th>{t("models.feedback.colGroup")}</th>
              <th>{t("models.feedback.colGood")}</th>
              <th>{t("models.feedback.colBad")}</th>
              <th>{t("models.feedback.colBadRate")}</th>
              <th>{t("models.feedback.colReasons")}</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket) => (
              <tr key={bucket.key} data-bucket-key={bucket.key} data-bucket-suppressed={bucket.suppressed ? "true" : "false"}>
                <td className="ad-record-title">{bucket.label}</td>
                {bucket.suppressed ? (
                  <td colSpan={4}>{t("models.feedback.suppressed", { count: bucket.minimumGroupSize })}</td>
                ) : (
                  <>
                    <td data-label={t("models.feedback.colGood")}>{bucket.goodCount ?? 0}</td>
                    <td data-label={t("models.feedback.colBad")}>{(bucket.badCount ?? 0) + (bucket.problemCount ?? 0)}</td>
                    <td data-label={t("models.feedback.colBadRate")}>{`${Math.round((bucket.badRate ?? 0) * 100)}%`}</td>
                    <td data-label={t("models.feedback.colReasons")}>
                      {bucket.mainReasons.length > 0 ? (
                        <div className="md-chips">
                          {bucket.mainReasons.map((entry) => (
                            <span key={entry.reason} className="md-chip">
                              {t(`workspace.feedback.reason.${entry.reason}`)} ({entry.count})
                            </span>
                          ))}
                        </div>
                      ) : "—"}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * Admin › Apps › AI models › Learning — AI Output Feedback Dashboard (BP69, Requirement X.1/X.4/X.6/X.7).
 * - Strictly checks capability availability and learning-management privilege before querying so
 *   zero 403/503 responses happen for delegated admins or workspaces without a configured AI model.
 * - Shows aggregate feedback rates & top reasons by task, release, skill, department, and feedback request with S.1 suppression.
 * - Lets administrators create & stop targeted Level 3 feedback requests (requiring at least one department or group).
 * - Lists privacy-safe evaluation candidates ("Bad" + note; zero user identity) for M.4 replay acceptance/dismissal.
 */
export function FeedbackDashboard({
  departments,
  canManageLearning = true,
}: {
  departments: readonly DeptSummary[];
  canManageLearning?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const available = useFeedbackCapabilityReady(capability("copilot.feedback.stats"));
  const enabled = canManageLearning && available;

  const [stats, setStats] = useState<FeedbackStats>();
  const [requests, setRequests] = useState<FeedbackRequest[]>([]);
  const [candidates, setCandidates] = useState<FeedbackEvalCandidate[]>([]);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [candidateState, setCandidateState] = useState<FeedbackEvalCandidateState>("offered");
  const [guidanceById, setGuidanceById] = useState<Record<string, string>>({});

  // Level 3 Feedback Request creation form state
  const [askerLabel, setAskerLabel] = useState("");
  const [targetKind, setTargetKind] = useState<FeedbackRequestTargetKind>("feature");
  const [targetId, setTargetId] = useState("minutes");
  const [targetLabel, setTargetLabel] = useState("");
  const [targetDeptId, setTargetDeptId] = useState("");
  const [targetGroupId, setTargetGroupId] = useState("");
  const [endsOn, setEndsOn] = useState(defaultEndDateInput);
  const [maxPerPerson, setMaxPerPerson] = useState(3);
  const [questionText, setQuestionText] = useState("");

  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadFeedback = useCallback(async (filterState: FeedbackEvalCandidateState) => {
    const seq = ++loadSeqRef.current;
    if (!enabled) {
      if (mountedRef.current) {
        setStats(undefined);
        setRequests([]);
        setCandidates([]);
        setGroups([]);
      }
      return;
    }
    try {
      const [statsRes, reqRes, candRes, groupRes] = await Promise.all([
        callCapability<FeedbackStats>("copilot.feedback.stats", {}),
        callCapability<{ requests: FeedbackRequest[] }>("copilot.feedbackRequest.list", {}),
        callCapability<{ candidates: FeedbackEvalCandidate[] }>("copilot.feedback.candidates.list", { state: filterState }),
        callCapability<GroupSummary[]>("organization.group.list", {}).catch(() => [] as GroupSummary[]),
      ]);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setStats(statsRes);
      setRequests(reqRes.requests ?? []);
      setCandidates(candRes.candidates ?? []);
      setGroups(Array.isArray(groupRes) ? groupRes : []);
      setFailure("");
    } catch (err) {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setFailure(errorText(err));
      }
    }
  }, [enabled]);

  useEffect(() => {
    void loadFeedback(candidateState);
  }, [loadFeedback, candidateState]);

  if (!enabled) return null;

  const hasAudience = Boolean(targetDeptId || targetGroupId);

  async function createRequest(event: FormEvent) {
    event.preventDefault();
    if (!askerLabel.trim() || !targetId.trim() || !targetLabel.trim() || !endsOn) return;
    if (!hasAudience) {
      setFailure(t("models.feedback.audienceRequiredHint"));
      return;
    }
    const parsedEnd = parseLocalEndOfDay(endsOn);
    if (!Number.isFinite(parsedEnd) || parsedEnd <= Date.now()) {
      setFailure(t("models.feedback.endDateFuture"));
      return;
    }
    setBusy(true);
    setFailure("");
    setStatusNote("");
    try {
      await callCapability("copilot.feedbackRequest.create", {
        askerLabel: askerLabel.trim(),
        targetKind,
        targetId: targetId.trim(),
        targetLabel: targetLabel.trim(),
        ...(targetDeptId ? { targetDepartments: [targetDeptId] } : {}),
        ...(targetGroupId ? { targetGroups: [targetGroupId] } : {}),
        endsAt: parsedEnd,
        maxPerPerson: Math.max(1, Math.min(50, Math.trunc(maxPerPerson || 3))),
        ...(questionText.trim() ? { questionText: questionText.trim() } : {}),
      });
      if (!mountedRef.current) return;
      setAskerLabel("");
      setTargetLabel("");
      setQuestionText("");
      setStatusNote(t("models.feedback.requestCreated"));
      await loadFeedback(candidateState);
    } catch (err) {
      if (mountedRef.current) setFailure(errorText(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function stopRequest(id: string) {
    setBusy(true);
    setFailure("");
    setStatusNote("");
    try {
      await callCapability("copilot.feedbackRequest.stop", { id });
      if (!mountedRef.current) return;
      setStatusNote(t("models.feedback.requestStopped"));
      await loadFeedback(candidateState);
    } catch (err) {
      if (mountedRef.current) setFailure(errorText(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function decideCandidate(feedbackId: string, decision: "accept" | "dismiss") {
    setBusy(true);
    setFailure("");
    setStatusNote("");
    try {
      const guidance = guidanceById[feedbackId]?.trim();
      await callCapability("copilot.feedback.candidates.decide", {
        feedbackId,
        decision,
        ...(decision === "accept" && guidance ? { expectedGuidance: guidance } : {}),
      });
      if (!mountedRef.current) return;
      setStatusNote(t(decision === "accept" ? "models.feedback.candidateAccepted" : "models.feedback.candidateDismissed"));
      await loadFeedback(candidateState);
    } catch (err) {
      if (mountedRef.current) setFailure(errorText(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  const deptName = (id: string) => departments.find((d) => d.id === id)?.displayPath ?? departments.find((d) => d.id === id)?.name ?? id;
  const groupName = (id: string) => groups.find((g) => g.id === id)?.name ?? id;
  const formatDate = (ms: number) => displayDate(ms, locale, { dateStyle: "medium" });

  return (
    <>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      {statusNote && <p className="md-notice" role="status">{statusNote}</p>}

      {/* Feedback Quality & Reasons (X.4 / X.6 S.1 suppression) */}
      <section
        className="ad-card md-learning-card"
        aria-label={t("models.feedback.statsTitle")}
        data-testid="learning-feedback-stats"
      >
        <div className="md-heading">
          <div>
            <h2>{t("models.feedback.statsTitle")}</h2>
            <p className="md-hint">{t("models.feedback.statsLead")}</p>
          </div>
          <button type="button" className="ad-button" disabled={busy} onClick={() => void loadFeedback(candidateState)}>
            {t("models.feedback.refresh")}
          </button>
        </div>

        {stats && (
          stats.overall.suppressed ? (
            <div className="md-suppressed-box" data-testid="learning-feedback-overall" data-suppressed="true">
              <strong>{t("models.feedback.suppressed", { count: stats.overall.minimumGroupSize })}</strong>
              <p className="md-hint">{t("models.feedback.suppressedBreakdowns")}</p>
            </div>
          ) : (
            <>
              <div className="md-kpi-grid" data-testid="learning-feedback-overall" data-suppressed="false">
                <div className="md-kpi">
                  <span className="md-kpi-label">{t("models.feedback.colGood")}</span>
                  <span className="md-kpi-value">{stats.overall.goodCount ?? 0}</span>
                </div>
                <div className="md-kpi">
                  <span className="md-kpi-label">{t("models.feedback.colBad")}</span>
                  <span className="md-kpi-value">{(stats.overall.badCount ?? 0) + (stats.overall.problemCount ?? 0)}</span>
                </div>
                <div className="md-kpi">
                  <span className="md-kpi-label">{t("models.feedback.colBadRate")}</span>
                  <span className="md-kpi-value">{`${Math.round((stats.overall.badRate ?? 0) * 100)}%`}</span>
                </div>
                <div className="md-kpi">
                  <span className="md-kpi-label">{t("models.feedback.colReasons")}</span>
                  <span className="md-kpi-value">
                    {stats.overall.mainReasons.length > 0
                      ? stats.overall.mainReasons.slice(0, 2).map((r) => `${t(`workspace.feedback.reason.${r.reason}`)} (${r.count})`).join(", ")
                      : "—"}
                  </span>
                </div>
              </div>

              <StatsBucketTable title={t("models.feedback.byTask")} buckets={stats.byTask} emptyLabel={t("models.feedback.emptyStats")} dimension="task" />
              <StatsBucketTable title={t("models.feedback.byRelease")} buckets={stats.byRelease} emptyLabel={t("models.feedback.emptyStats")} dimension="release" />
              <StatsBucketTable title={t("models.feedback.bySkill")} buckets={stats.bySkill} emptyLabel={t("models.feedback.emptyStats")} dimension="skill" />
              <StatsBucketTable title={t("models.feedback.byDepartment")} buckets={stats.byDepartment} emptyLabel={t("models.feedback.emptyStats")} dimension="department" />
              <StatsBucketTable title={t("models.feedback.byRequest")} buckets={stats.byFeedbackRequest} emptyLabel={t("models.feedback.emptyStats")} dimension="request" />
            </>
          )
        )}
      </section>

      {/* Level 3 Targeted Feedback Requests (X.1) */}
      <section
        className="ad-card md-learning-card"
        aria-label={t("models.feedback.requestsTitle")}
        data-testid="learning-feedback-requests"
      >
        <h2>{t("models.feedback.requestsTitle")}</h2>
        <p className="md-hint">{t("models.feedback.requestsLead")}</p>
        <form className="md-learning-form" onSubmit={(event) => void createRequest(event)}>
          <div className="md-fields">
            <label className="md-field">
              <span>{t("models.feedback.askerLabel")}</span>
              <input
                value={askerLabel}
                maxLength={120}
                placeholder={t("models.feedback.askerPlaceholder")}
                required
                onChange={(e) => setAskerLabel(e.target.value)}
              />
            </label>
            <label className="md-field">
              <span>{t("models.feedback.targetKind")}</span>
              <SelectControl value={targetKind} onChange={(e) => setTargetKind(e.target.value as FeedbackRequestTargetKind)}>
                {feedbackRequestTargetKinds.map((kind) => (
                  <option key={kind} value={kind}>{t(`models.feedback.targetKind.${kind}`)}</option>
                ))}
              </SelectControl>
            </label>
            <label className="md-field">
              <span>{t("models.feedback.targetId")}</span>
              <input
                value={targetId}
                maxLength={200}
                placeholder={t("models.feedback.targetIdPlaceholder")}
                required
                onChange={(e) => setTargetId(e.target.value)}
              />
            </label>
            <label className="md-field">
              <span>{t("models.feedback.targetLabel")}</span>
              <input
                value={targetLabel}
                maxLength={200}
                placeholder={t("models.feedback.targetLabelPlaceholder")}
                required
                onChange={(e) => setTargetLabel(e.target.value)}
              />
            </label>
          </div>
          <div className="md-fields">
            <label className="md-field">
              <span>{t("models.feedback.targetDepartment")}</span>
              <SelectControl value={targetDeptId} onChange={(e) => setTargetDeptId(e.target.value)}>
                <option value="">{t("models.feedback.selectDepartment")}</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.displayPath ?? d.name}</option>
                ))}
              </SelectControl>
            </label>
            <label className="md-field">
              <span>{t("models.feedback.targetGroup")}</span>
              <SelectControl value={targetGroupId} onChange={(e) => setTargetGroupId(e.target.value)}>
                <option value="">{t("models.feedback.selectGroup")}</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </SelectControl>
            </label>
            <label className="md-field">
              <span>{t("models.feedback.endsOn")}</span>
              <input type="date" value={endsOn} required onChange={(e) => setEndsOn(e.target.value)} />
            </label>
            <label className="md-field">
              <span>{t("models.feedback.maxPerPerson")}</span>
              <input
                type="number"
                min={1}
                max={50}
                value={maxPerPerson}
                onChange={(e) => setMaxPerPerson(Number(e.target.value))}
              />
            </label>
          </div>
          {!hasAudience && (
            <p className="md-hint" data-testid="feedback-request-audience-hint">
              {t("models.feedback.audienceRequiredHint")}
            </p>
          )}
          <label className="md-field">
            <span>{t("models.feedback.questionText")}</span>
            <input
              value={questionText}
              maxLength={400}
              placeholder={t("models.feedback.questionPlaceholder")}
              onChange={(e) => setQuestionText(e.target.value)}
            />
          </label>
          <div className="ad-actions">
            <button
              type="submit"
              className="ad-button primary"
              disabled={busy || !askerLabel.trim() || !targetId.trim() || !targetLabel.trim() || !endsOn || !hasAudience}
              data-testid="create-feedback-request-submit"
            >
              {t("models.feedback.createRequest")}
            </button>
          </div>
        </form>

        {requests.length === 0 ? (
          <p className="ad-message">{t("models.feedback.noRequests")}</p>
        ) : (
          <table className="ad-table md-table">
            <thead>
              <tr>
                <th>{t("models.feedback.askerLabel")}</th>
                <th>{t("models.feedback.targetLabel")}</th>
                <th>{t("models.feedback.audience")}</th>
                <th>{t("models.feedback.endsOn")}</th>
                <th>{t("models.releases.status")}</th>
                <th>{t("models.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((req) => {
                const audienceParts = [
                  ...req.targetDepartments.map(deptName),
                  ...req.targetGroups.map(groupName),
                ];
                return (
                  <tr key={req.id} data-feedback-request-id={req.id} data-request-status={req.status}>
                    <td><strong>{req.askerLabel}</strong></td>
                    <td>
                      <strong>{req.targetLabel}</strong>
                      <span className="md-sub">{t(`models.feedback.targetKind.${req.targetKind}`)} · <code>{req.targetId}</code></span>
                    </td>
                    <td>{audienceParts.length > 0 ? audienceParts.join(", ") : t("models.feedback.audienceEveryone")}</td>
                    <td>{formatDate(req.endsAt)}</td>
                    <td><span className="ad-status">{t(`models.feedback.requestStatus.${req.status}`)}</span></td>
                    <td className="md-row-actions">
                      {req.status === "active" && (
                        <button
                          type="button"
                          className="ad-button"
                          disabled={busy}
                          data-testid="stop-feedback-request"
                          onClick={() => void stopRequest(req.id)}
                        >
                          {t("models.feedback.stopRequest")}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {/* Candidate Evaluation Cases ("Bad" + note -> M.4 sandbox replay; X.4 / X.6 privacy-safe) */}
      <section
        className="ad-card md-learning-card"
        aria-label={t("models.feedback.candidatesTitle")}
        data-testid="learning-feedback-candidates"
      >
        <div className="md-heading">
          <h2>{t("models.feedback.candidatesTitle")}</h2>
          <label className="md-field md-fb-inline-filter">
            <span>{t("models.feedback.candidateFilter")}</span>
            <SelectControl
              value={candidateState}
              onChange={(e) => setCandidateState(e.target.value as FeedbackEvalCandidateState)}
            >
              {feedbackEvalCandidateStates.filter((s) => s !== "none").map((state) => (
                <option key={state} value={state}>{t(`models.feedback.candidateState.${state}`)}</option>
              ))}
            </SelectControl>
          </label>
        </div>
        <p className="md-hint">{t("models.feedback.candidatesLead")}</p>

        {candidates.length === 0 ? (
          <p className="ad-message">{t("models.feedback.noCandidates")}</p>
        ) : (
          <ul className="md-sample-list">
            {candidates.map((cand) => (
              <li key={cand.feedbackId} className="ad-card md-fb-candidate" data-feedback-id={cand.feedbackId}>
                <div className="md-heading">
                  <div className="md-chips">
                    <span className="md-badge-role">{t(`models.feedback.outputKind.${cand.outputKind}`)}</span>
                    {cand.taskId && <span className="md-chip">{t("models.feedback.tagTask", { id: cand.taskId })}</span>}
                    {cand.skillId && <span className="md-chip">{t("models.feedback.tagSkill", { id: cand.skillId })}</span>}
                    {cand.releaseId && <span className="md-chip">{t("models.feedback.tagRelease", { id: cand.releaseId })}</span>}
                    {cand.reasons.map((reason) => (
                      <span key={reason} className="md-badge-override">{t(`workspace.feedback.reason.${reason}`)}</span>
                    ))}
                  </div>
                  <span className="ad-status">{t(`models.feedback.candidateState.${cand.evalCandidateState}`)}</span>
                </div>
                <p className="md-fb-note-text">{cand.note}</p>
                {cand.outputSnapshot?.text && (
                  <pre className="md-sample-pre">{cand.outputSnapshot.text}</pre>
                )}
                {cand.evalCandidateState === "offered" && (
                  <div className="md-fb-candidate-actions">
                    <input
                      type="text"
                      className="md-fb-guidance-input"
                      maxLength={1000}
                      value={guidanceById[cand.feedbackId] ?? ""}
                      aria-label={t("models.feedback.guidanceLabel")}
                      placeholder={t("models.feedback.guidancePlaceholder")}
                      onChange={(e) => setGuidanceById((prev) => ({ ...prev, [cand.feedbackId]: e.target.value }))}
                    />
                    <div className="ad-actions">
                      <button
                        type="button"
                        className="ad-button primary"
                        disabled={busy}
                        data-testid="feedback-candidate-accept"
                        onClick={() => void decideCandidate(cand.feedbackId, "accept")}
                      >
                        {t("models.feedback.acceptCandidate")}
                      </button>
                      <button
                        type="button"
                        className="ad-button"
                        disabled={busy}
                        data-testid="feedback-candidate-dismiss"
                        onClick={() => void decideCandidate(cand.feedbackId, "dismiss")}
                      >
                        {t("models.feedback.dismissCandidate")}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
