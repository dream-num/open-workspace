import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { capability as feedbackCap, useFeedbackCapabilityReady } from "@open-workspace/client-core/ai-feedback";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { FeedbackRecord, FeedbackUserPreferences } from "@open-workspace/core/ai-feedback";
import type { LearningCapturePolicy, LearningErasureRecord } from "@open-workspace/core/learning";
import type { LearningProposalRecord } from "@open-workspace/core/process-ops";
import "./models.css";

interface MineResponse {
  notice: string;
  departmentId?: string;
  departmentName?: string;
  structureCaptureEnabled: boolean;
  contentCaptureEnabled: boolean;
  contentEnabledApps: string[];
  applicablePolicies: LearningCapturePolicy[];
  optOut: { structureOptOut: boolean; contentOptOut: boolean; reason?: string };
  erased: boolean;
  ownSummary: {
    totalCaptures: number;
    structureOnlyCaptures: number;
    contentCaptures: number;
    byApp: Record<string, number>;
    byOutcome: Record<string, number>;
  };
  pendingProposals: LearningProposalRecord[];
}

interface DecideResponse {
  proposal?: LearningProposalRecord;
  createdSkillId?: string;
  publishedSkillId?: string;
  draftedSkill?: { id?: string; name?: string; description?: string; scope?: string; published?: boolean };
  flowId?: string;
  flowUrl?: string;
  draftedFlow?: { id?: string; name?: string; description?: string; enabled?: boolean; flowUrl?: string };
}

const capability = feedbackCap;
const safeFlowHref = (raw?: string) => (raw && /^#\/flows(?:\/|$)/.test(raw) ? raw : "#/flows");

export default function MyLearningPage({ app }: AppPageProps) {
  const t = useT();
  const who = useSession();
  const modelsConfigured = Boolean(who?.modelsConfigured);
  const locale = useLocale();
  const [data, setData] = useState<MineResponse>();
  const [structureOptOut, setStructureOptOut] = useState(false);
  const [contentOptOut, setContentOptOut] = useState(false);
  const [erasureReason, setErasureReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [acceptedOutcome, setAcceptedOutcome] = useState<DecideResponse | null>(null);
  const [hideBadgesOwnView, setHideBadgesOwnView] = useState(false);
  const feedbackAvailable = useFeedbackCapabilityReady(capability("copilot.feedback.list"));
  const [feedbackRequestsEnabled, setFeedbackRequestsEnabled] = useState(true);
  const [myFeedback, setMyFeedback] = useState<FeedbackRecord[]>([]);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const feedbackSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      feedbackSeqRef.current += 1;
    };
  }, []);

  const loadPreferences = useCallback(async () => {
    const prefRes = await callCapability<{ preferences?: { hideBadgesOwnView?: boolean } }>("models.disclosure.preferences.get", {}).catch(() => undefined);
    if (mountedRef.current && prefRes?.preferences) setHideBadgesOwnView(Boolean(prefRes.preferences.hideBadgesOwnView));
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const [res] = await Promise.all([
        callCapability<MineResponse>("models.learning.mine", {}),
        loadPreferences(),
      ]);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setData(res);
      setStructureOptOut(Boolean(res.optOut?.structureOptOut));
      setContentOptOut(Boolean(res.optOut?.contentOptOut));
      setFailure("");
    } catch (err) {
      if (mountedRef.current && loadSeqRef.current === seq) setFailure(errorText(err));
    }
  }, [loadPreferences]);

  useEffect(() => {
    const seq = ++feedbackSeqRef.current;
    if (!modelsConfigured || !feedbackAvailable) {
      setMyFeedback([]);
      return;
    }
    void Promise.all([
      callCapability<FeedbackUserPreferences>("copilot.feedback.preferences.get", {}).catch(() => undefined),
      callCapability<{ items: FeedbackRecord[] }>("copilot.feedback.list", { limit: 100 }).catch(() => ({ items: [] as FeedbackRecord[] })),
    ]).then(([fbPrefs, fbList]) => {
      if (!mountedRef.current || feedbackSeqRef.current !== seq) return;
      if (fbPrefs) setFeedbackRequestsEnabled(Boolean(fbPrefs.requestsEnabled));
      setMyFeedback(fbList.items ?? []);
    });
  }, [modelsConfigured, feedbackAvailable]);

  async function toggleFeedbackRequests(next: boolean) {
    setFeedbackRequestsEnabled(next);
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<FeedbackUserPreferences>("copilot.feedback.preferences.set", {
        requestsEnabled: next,
      });
      setFeedbackRequestsEnabled(Boolean(res.requestsEnabled));
      setStatusNote(t("models.mine.feedbackPrefsSaved"));
    } catch (err) {
      setFeedbackRequestsEnabled(!next);
      setFailure(errorText(err));
    } finally { setBusy(false); }
  }

  async function deleteFeedbackItem(id: string) {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await callCapability("copilot.feedback.delete", { id });
      setMyFeedback((prev) => prev.filter((item) => item.id !== id));
      setStatusNote(t("models.mine.feedbackDeleted"));
    } catch (err) {
      setFailure(errorText(err));
    } finally { setBusy(false); }
  }

  async function toggleOwnViewBadges(next: boolean) {
    setHideBadgesOwnView(next);
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<{ preferences: { hideBadgesOwnView: boolean } }>("models.disclosure.preferences.set", {
        hideBadgesOwnView: next,
      });
      setHideBadgesOwnView(res.preferences.hideBadgesOwnView);
      setStatusNote(t("models.disclosure.ownViewSaved"));
    } catch (err) {
      setHideBadgesOwnView(!next);
      setFailure(errorText(err));
    } finally { setBusy(false); }
  }

  useEffect(() => {
    if (who === undefined) return;
    if (modelsConfigured) void load();
    else void loadPreferences();
  }, [who, modelsConfigured, load, loadPreferences]);

  async function saveOptOut(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      await callCapability("models.learning.optout.set", { structureOptOut, contentOptOut });
      setStatusNote(t("models.mine.optOutSaved"));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function requestErasure(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<LearningErasureRecord>("models.learning.erasure.request", {
        ...(erasureReason.trim() ? { reason: erasureReason.trim() } : {}),
      });
      setErasureReason("");
      setStatusNote(t("models.mine.erasureRequested", {
        purged: res.capturesPurged,
        affected: res.affectedReleases.length,
      }));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function scanMine() {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "personal" });
      setStatusNote(t("models.learning.proposalsScanned", { count: res.created.length }));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  async function decide(id: string, decision: "accept" | "decline") {
    setBusy(true); setFailure(""); setStatusNote("");
    try {
      const res = await callCapability<DecideResponse>("models.learning.proposals.decide", { id, decision });
      setAcceptedOutcome(decision === "accept" ? res : null);
      setStatusNote(decision === "accept" ? t("models.learning.proposalAccepted") : t("models.learning.proposalDeclined"));
      await load();
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }

  return <>
    <ProductBar app={app}/>
    <main className="md-mine-page" aria-label={t("models.mine.title")}>
      <h1>{t("models.mine.title")}</h1>
      <p className="ad-lead">{t("models.mine.lead")}</p>
      {who !== undefined && !modelsConfigured && (
        <section className="ad-card md-learning-card" data-testid="my-learning-no-model">
          <h2>{t("models.mine.noModelTitle")}</h2>
          <p className="md-hint" role="status">{t("models.mine.noModelBody")}</p>
        </section>
      )}
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      {statusNote && <p className="md-notice" role="status">{statusNote}</p>}

      {modelsConfigured && data && <>
        <section className="ad-card md-learning-card" aria-label={t("models.mine.switchesTitle")}>
          <h2>{t("models.mine.switchesTitle")}</h2>
          <p className="md-hint">{data.notice}</p>
          {data.departmentName && <p><strong>{t("models.mine.department", { name: data.departmentName })}</strong></p>}
          <div className="md-chips">
            <span className="md-chip">{t("models.mine.structureState", { state: data.structureCaptureEnabled ? t("models.learning.on") : t("models.learning.off") })}</span>
            <span className="md-chip">{t("models.mine.contentState", { state: data.contentCaptureEnabled ? t("models.learning.on") : t("models.learning.off") })}</span>
            {data.erased && <span className="md-badge-override">{t("models.mine.erasedActive")}</span>}
          </div>
          <div>
            <h3>{t("models.mine.contentEnabledApps")}</h3>
            {data.contentEnabledApps.length > 0 ? (
              <div className="md-chips" data-content-apps="true">
                {data.contentEnabledApps.map((appId) => (
                  <span key={appId} className="md-chip"><code>{appId}</code></span>
                ))}
              </div>
            ) : (
              <p className="md-hint">{t("models.mine.noContentApps")}</p>
            )}
          </div>
          {(data.applicablePolicies ?? []).length > 0 && (
            <>
              <h3>{t("models.mine.applicablePoliciesTitle")}</h3>
              <table className="ad-table md-table" data-applicable-policies="true">
                <thead><tr>
                  <th>{t("models.learning.scope")}</th>
                  <th>{t("models.learning.app")}</th>
                  <th>{t("models.learning.structureCaptureShort")}</th>
                  <th>{t("models.learning.contentCaptureShort")}</th>
                </tr></thead>
                <tbody>{(data.applicablePolicies ?? []).map((p) => (
                  <tr key={`${p.scopeType}:${p.scopeId}:${p.app}`}>
                    <td>{p.scopeType === "organization" ? t("models.learning.scopeOrg") : (data.departmentId === p.scopeId && data.departmentName ? data.departmentName : p.scopeId)}</td>
                    <td><code>{p.app}</code></td>
                    <td>{p.structureCapture ? t("models.learning.on") : t("models.learning.off")}</td>
                    <td>{p.contentCapture ? t("models.learning.on") : t("models.learning.off")}</td>
                  </tr>
                ))}</tbody>
              </table>
            </>
          )}
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.optOutTitle")}>
          <h2>{t("models.mine.optOutTitle")}</h2>
          <form className="md-learning-form" onSubmit={(e) => void saveOptOut(e)}>
            <label className="md-check">
              <input type="checkbox" checked={structureOptOut} onChange={(e) => setStructureOptOut(e.target.checked)}/>
              <span>{t("models.mine.optOutStructure")}</span>
            </label>
            <label className="md-check">
              <input type="checkbox" checked={contentOptOut} onChange={(e) => setContentOptOut(e.target.checked)}/>
              <span>{t("models.mine.optOutContent")}</span>
            </label>
            <div className="ad-actions">
              <button type="submit" className="ad-button primary" disabled={busy}>{t("models.mine.saveOptOut")}</button>
            </div>
          </form>
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.erasureTitle")}>
          <h2>{t("models.mine.erasureTitle")}</h2>
          <p className="md-hint">{t("models.mine.erasureLead")}</p>
          {data.erased && <p className="md-notice" role="status">{t("models.mine.erasedActive")}</p>}
          <form className="md-learning-form" onSubmit={(e) => void requestErasure(e)}>
            <label className="md-field">
              <span>{t("models.mine.erasureReason")}</span>
              <input value={erasureReason} onChange={(e) => setErasureReason(e.target.value)} placeholder={t("models.mine.erasureReasonPlaceholder")}/>
            </label>
            <div className="ad-actions">
              <button type="submit" className="ad-button" disabled={busy}>{t("models.mine.requestErasure")}</button>
            </div>
          </form>
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.summaryTitle")}>
          <h2>{t("models.mine.summaryTitle")}</h2>
          <p>{t("models.mine.summaryCounts", {
            total: data.ownSummary.totalCaptures,
            structure: data.ownSummary.structureOnlyCaptures,
            content: data.ownSummary.contentCaptures,
          })}</p>
          <div className="md-chips">
            {Object.entries(data.ownSummary.byApp).map(([appName, count]) => (
              <span key={appName} className="md-chip">{appName}: {count}</span>
            ))}
          </div>
        </section>

        <section className="ad-card md-learning-card" aria-label={t("models.mine.proposalsTitle")}>
          <div className="md-heading">
            <h2>{t("models.mine.proposalsTitle")}</h2>
            <button type="button" className="ad-button" disabled={busy} onClick={() => void scanMine()}>{t("models.mine.scanMine")}</button>
          </div>
          {data.pendingProposals.length === 0 ? <p className="ad-message">{t("models.mine.noProposals")}</p> : (
            <ul className="md-sample-list">{data.pendingProposals.map((prop) => (
              <li key={prop.id} className="ad-card">
                <div className="md-heading">
                  <div>
                    <strong>{prop.title}</strong>
                    <span className="md-sub">{prop.description}</span>
                  </div>
                  <div className="ad-actions">
                    <button type="button" className="ad-button primary" disabled={busy} onClick={() => void decide(prop.id, "accept")}>{t("models.learning.proposalAccept")}</button>
                    <button type="button" className="ad-button" disabled={busy} onClick={() => void decide(prop.id, "decline")}>{t("models.learning.proposalDecline")}</button>
                  </div>
                </div>
              </li>
            ))}</ul>
          )}
          {acceptedOutcome && (acceptedOutcome.flowId || acceptedOutcome.draftedFlow || acceptedOutcome.createdSkillId || acceptedOutcome.draftedSkill) && (
            <div className="md-impact" role="status" data-accepted-proposal="true">
              {(acceptedOutcome.flowId || acceptedOutcome.draftedFlow) && (
                <>
                  <h3>{t("models.mine.flowDraftCreated")}</h3>
                  <p>
                    <strong>{acceptedOutcome.draftedFlow?.name ?? acceptedOutcome.proposal?.title ?? ""}</strong>
                    {acceptedOutcome.flowId && <> · <code>{acceptedOutcome.flowId}</code></>}
                  </p>
                  <p>{t("models.mine.flowDisabledNote")}</p>
                  <div className="ad-actions">
                    <a className="ad-button primary" href={safeFlowHref(acceptedOutcome.flowUrl ?? acceptedOutcome.draftedFlow?.flowUrl)}>
                      {t("models.mine.openFlowEditor")}
                    </a>
                  </div>
                </>
              )}
              {(acceptedOutcome.createdSkillId || acceptedOutcome.draftedSkill) && (
                <>
                  <h3>{t("models.mine.skillCreated")}</h3>
                  <p>
                    <strong>{acceptedOutcome.draftedSkill?.name ?? acceptedOutcome.proposal?.title ?? ""}</strong>
                    {acceptedOutcome.createdSkillId && <> · <code>{acceptedOutcome.createdSkillId}</code></>}
                  </p>
                  <p>{acceptedOutcome.publishedSkillId ? t("models.mine.skillPublishedNote") : t("models.mine.skillPersonalNote")}</p>
                </>
              )}
            </div>
          )}
        </section>
      </>}

      {who !== undefined && <section className="ad-card md-learning-card" aria-label={t("models.disclosure.ownViewTitle")} data-testid="ai-disclosure-own-view-card">
          <h2>{t("models.disclosure.ownViewTitle")}</h2>
          <p className="md-sub">{t("models.disclosure.ownViewLead")}</p>
          <label className="md-disclosure-toggle">
            <input
              type="checkbox"
              data-testid="ai-disclosure-hide-own-view"
              checked={hideBadgesOwnView}
              disabled={busy}
              onChange={(e) => void toggleOwnViewBadges(e.target.checked)}
            />
            <span>
              <strong>{t("models.disclosure.ownViewToggle")}</strong>
              <small>{t("models.disclosure.ownViewBoundary")}</small>
            </span>
          </label>
        </section>}

      {modelsConfigured && feedbackAvailable && <>
          <section className="ad-card md-learning-card" aria-label={t("models.mine.feedbackPrefsTitle")} data-testid="my-feedback-prefs-card">
            <h2>{t("models.mine.feedbackPrefsTitle")}</h2>
            <p className="md-sub">{t("models.mine.feedbackPrefsLead")}</p>
            <label className="md-disclosure-toggle">
              <input
                type="checkbox"
                data-testid="my-feedback-requests-toggle"
                checked={feedbackRequestsEnabled}
                disabled={busy}
                onChange={(e) => void toggleFeedbackRequests(e.target.checked)}
              />
              <span>
                <strong>{t("models.mine.feedbackRequestsToggle")}</strong>
                <small>{t("models.mine.feedbackRequestsHint")}</small>
              </span>
            </label>
          </section>

          <section className="ad-card md-learning-card" aria-label={t("models.mine.feedbackListTitle")} data-testid="my-feedback-list">
            <h2>{t("models.mine.feedbackListTitle")}</h2>
            <p className="md-hint">{t("models.mine.feedbackListLead")}</p>
            {myFeedback.length === 0 ? (
              <p className="ad-message">{t("models.mine.feedbackEmpty")}</p>
            ) : (
              <table className="ad-table md-table">
                <thead>
                  <tr>
                    <th>{t("models.disclosure.auditColTime")}</th>
                    <th>{t("models.mine.feedbackColOutput")}</th>
                    <th>{t("models.mine.feedbackColVerdict")}</th>
                    <th>{t("models.mine.feedbackColReasons")}</th>
                    <th>{t("models.mine.feedbackColNote")}</th>
                    <th>{t("models.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {myFeedback.map((item) => (
                    <tr key={item.id} data-feedback-id={item.id}>
                      <td>{displayDate(item.createdAt, locale, { dateStyle: "medium", timeStyle: "short" })}</td>
                      <td>{t(`models.feedback.outputKind.${item.outputKind}`)}</td>
                      <td><span className="ad-status">{item.verdict ? t(`models.feedback.verdict.${item.verdict}`) : "—"}</span></td>
                      <td>
                        {item.reasons.length > 0 ? (
                          <div className="md-chips">
                            {item.reasons.map((reason) => (
                              <span key={reason} className="md-chip">{t(`workspace.feedback.reason.${reason}`)}</span>
                            ))}
                          </div>
                        ) : "—"}
                      </td>
                      <td>{item.note || "—"}</td>
                      <td className="md-row-actions">
                        <button
                          type="button"
                          className="ad-button"
                          disabled={busy}
                          data-testid="my-feedback-delete"
                          onClick={() => void deleteFeedbackItem(item.id)}
                        >
                          {t("models.mine.feedbackDelete")}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>}
    </main>
  </>;
}
