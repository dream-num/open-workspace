import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { displayMoney } from "@open-workspace/client-core/localization";
import { displayDate } from "@open-workspace/client-core/model";
import { useEffect, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import {
  Bell, Check, ChevronLeft, MessageSquare, RotateCcw, Send, UserPlus, X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { starterChoice } from "@open-workspace/core/approval-starters";
import type { ApprovalFormField, ApprovalRequestDetail } from "@open-workspace/core/approvals";
import { hasExplicitAiDisclosureText } from "@open-workspace/core/ai-disclosure";
import { approvalsApi, type ApprovalSummaryResult } from "./api";
import { FormFieldsInput } from "./FormFieldsInput";

interface RequestDetailProps {
  id: string;
  onBack: () => void;
  onChanged: () => void;
}

function formatTime(ts: number, locale: string) {
  return displayDate(ts, locale, { dateStyle: "medium", timeStyle: "short" });
}

function OnBehalfOf({ userId, name, template }: { userId?: string; name: string; template: string }) {
  const [before, after = ""] = template.split("\u0000");
  if (!userId) return <>{before}{name}{after}</>;
  return <>{before}<PersonChip id={userId} name={name} size={18} />{after}</>;
}

export function RequestDetail({ id, onBack, onChanged }: RequestDetailProps) {
  const t = useT();
  const locale = useLocale();
  const [detail, setDetail] = useState<ApprovalRequestDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [decisionComment, setDecisionComment] = useState("");
  const [returnOpen, setReturnOpen] = useState(false);
  const [returnComment, setReturnComment] = useState("");
  const [resubmitOpen, setResubmitOpen] = useState(false);
  const [resubmitTitle, setResubmitTitle] = useState("");
  const [resubmitValues, setResubmitValues] = useState<Record<string, unknown>>({});
  const [resubmitNote, setResubmitNote] = useState("");
  const [addApproverOpen, setAddApproverOpen] = useState(false);
  const [addApproverPick, setAddApproverPick] = useState<{ id: string; name: string } | null>(null);
  const [addApproverPos, setAddApproverPos] = useState<"current_step" | "after_current">("after_current");
  const [addApproverLabel, setAddApproverLabel] = useState("");
  const [commentText, setCommentText] = useState("");
  const [summary, setSummary] = useState<ApprovalSummaryResult | null>(null);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const next = await approvalsApi.getRequest(id);
      setDetail(next);
      setResubmitTitle(next.title);
      setResubmitValues(next.formValues);
    } catch (cause) {
      setError(errorText(cause));
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setSummary(null);
    setReturnOpen(false);
    setResubmitOpen(false);
    setAddApproverOpen(false);
    void load();
  }, [id]);

  async function decide(decision: "approved" | "declined") {
    if (!detail) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await approvalsApi.decideRequest({
        id: detail.id,
        decision,
        ...(decisionComment.trim() ? { comment: decisionComment.trim() } : {}),
      });
      setDetail(updated);
      setDecisionComment("");
      setNotice(decision === "approved" ? t("approvals.notice.approved") : t("approvals.notice.declined"));
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function submitReturn() {
    if (!detail || !returnComment.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await approvalsApi.returnRequest({ id: detail.id, comment: returnComment.trim() });
      setDetail(updated);
      setReturnComment("");
      setReturnOpen(false);
      setNotice(t("approvals.notice.returned"));
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function submitResubmit() {
    if (!detail) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await approvalsApi.resubmitRequest({
        id: detail.id,
        title: resubmitTitle.trim() || detail.title,
        formValues: resubmitValues,
        ...(resubmitNote.trim() ? { note: resubmitNote.trim() } : {}),
      });
      setDetail(updated);
      setResubmitOpen(false);
      setResubmitNote("");
      setNotice(t("approvals.notice.resubmitted"));
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function withdraw() {
    if (!detail) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await approvalsApi.withdrawRequest({ id: detail.id });
      setDetail(updated);
      setNotice(t("approvals.notice.withdrawn"));
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function submitAddApprover() {
    if (!detail || !addApproverPick) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await approvalsApi.addApprover({
        id: detail.id,
        userId: addApproverPick.id,
        position: addApproverPos,
        ...(addApproverLabel.trim() ? { label: addApproverLabel.trim() } : {}),
      });
      setDetail(updated);
      setAddApproverPick(null);
      setAddApproverLabel("");
      setAddApproverOpen(false);
      setNotice(t("approvals.notice.approverAdded"));
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function postComment() {
    if (!detail || !commentText.trim()) return;
    setBusy(true);
    setError("");
    try {
      const created = await approvalsApi.commentRequest({ id: detail.id, body: commentText.trim() });
      setDetail({ ...detail, comments: [...detail.comments, created] });
      setCommentText("");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runSummarize() {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      const res = await approvalsApi.summarizeRequest({ id: detail.id, draftComment: true });
      setSummary(res);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function sendReminder() {
    if (!detail) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await approvalsApi.remindRequest({ id: detail.id });
      setNotice(t("approvals.notice.reminded", { count: res.remindedUserIds.length }));
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  function renderFormValue(field: ApprovalFormField, val: unknown) {
    // An internal request link carries no title or copied content. Opening it checks the reader again.
    if (typeof val === "string" && /^#\/approvals\/[a-f0-9-]{36}$/i.test(val)
      && ["short_answer", "short_text", "paragraph"].includes(field.type)) {
      return <a href={val}>{t("approvals.detail.openReference")}</a>;
    }
    if (typeof val === "string" && detail?.templateSlug && field.type === "single_select") {
      return starterChoice(detail.templateSlug, field, val, locale);
    }
    if (field.type === "line_items") {
      const rows = Array.isArray(val)
        ? (val as Record<string, unknown>[])
        : val && typeof val === "object" && "rows" in val && Array.isArray((val as { rows: unknown }).rows)
          ? ((val as { rows: Record<string, unknown>[] }).rows)
          : [];
      const cols = field.lineItemColumns ?? field.columns ?? [];
      if (rows.length > 0 && cols.length > 0) {
        return (
          <table className="ap-table">
            <thead>
              <tr>
                {cols.map((col) => (
                  <th key={col.id}>{col.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, idx) => (
                <tr key={idx}>
                  {cols.map((col) => (
                    <td key={col.id}>{row[col.id] === undefined || row[col.id] === null ? "" : String(row[col.id])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        );
      }
    }
    if (val && typeof val === "object" && !Array.isArray(val)) {
      if ("amount" in val && "currency" in val) {
        const c = val as { amount: number; currency: string };
        return displayMoney(Number(c.amount), c.currency);
      }
      const entries = Object.entries(val as Record<string, unknown>);
      if (entries.length) {
        return entries.map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`).join("; ");
      }
    }
    if (Array.isArray(val)) {
      return val.map((item) => (item && typeof item === "object" && "fileName" in item ? String((item as { fileName: string }).fileName) : String(item))).join(", ");
    }
    if (typeof val === "boolean") return val ? t("approvals.yes") : t("approvals.no");
    return val === undefined || val === null || val === "" ? "—" : String(val);
  }

  if (loading) return <LoadingBar label={t("approvals.loading")}/>;
  if (!detail) {
    return (
      <div>
        <button type="button" className="ap-btn-inline" onClick={onBack}>
          <ChevronLeft size={16} />
          {t("approvals.action.back")}
        </button>
        {error && (
          <p role="alert" className="ap-error">
            {error}
          </p>
        )}
      </div>
    );
  }

  const [requesterBefore, requesterAfter = ""] = t("approvals.detail.requester", { name: "\u0000" }).split("\u0000");
  const onBehalfTemplate = t("approvals.onBehalfOf", { name: "\u0000" });

  return (
    <div className="ap-form" style={{ gap: 16 }}>
      <div className="ap-panel-head" style={{ marginBottom: 4 }}>
        <div className="ap-row">
          <button type="button" className="ap-btn-inline" onClick={onBack}>
            <ChevronLeft size={16} />
            {t("approvals.action.back")}
          </button>
          <h1>{detail.title}</h1>
        </div>
        <div className="ap-chip-row">
          <span className={`ap-pill ap-pill-status-${detail.status}`}>{t(`approvals.status.${detail.status}`)}</span>
          {detail.templateVersion && (
            <span className="ap-pill">{t("approvals.versionBadge", { version: detail.templateVersion })}</span>
          )}
          {detail.resubmissionCount > 0 && (
            <span className="ap-pill">{t("approvals.detail.resubmittedCount", { count: detail.resubmissionCount })}</span>
          )}
        </div>
      </div>

      <div className="ap-card-meta">
        <span className="ap-btn-inline">
          {requesterBefore}
          <PersonChip id={detail.requesterId} name={detail.requesterName} size={22} />
          {requesterAfter}
        </span>
        {detail.templateName && <span>{t("approvals.detail.template", { name: detail.templateName })}</span>}
        <span>{formatTime(detail.createdAt, locale)}</span>
      </div>

      {error && (
        <p role="alert" className="ap-error">
          {error}
        </p>
      )}
      {notice && <p className="ap-notice">{notice}</p>}

      <div className="ap-detail-grid">
        <div className="ap-form" style={{ gap: 16 }}>
          {/* Action bar for approver / submitter */}
          {(detail.canDecide || detail.canResubmit || detail.canWithdraw || detail.canAddApprover || detail.status === "pending") && (
            <section className="ap-section-box ap-section-tonal">
              <div className="ap-row">
                {detail.canDecide && (
                  <>
                    <button type="button" className="ap-primary ap-btn-inline" disabled={busy} onClick={() => decide("approved")}>
                      <Check size={16} />
                      {t("approvals.action.approve")}
                    </button>
                    <button type="button" className="ap-danger ap-btn-inline" disabled={busy} onClick={() => decide("declined")}>
                      <X size={16} />
                      {t("approvals.action.decline")}
                    </button>
                  </>
                )}
                {detail.canReturn && (
                  <button type="button" className="ap-secondary ap-btn-inline" disabled={busy} onClick={() => setReturnOpen((v) => !v)}>
                    <RotateCcw size={16} />
                    {t("approvals.action.return")}
                  </button>
                )}
                {detail.canResubmit && (
                  <button type="button" className="ap-primary ap-btn-inline" disabled={busy} onClick={() => setResubmitOpen((v) => !v)}>
                    <RotateCcw size={16} />
                    {t("approvals.action.editResubmit")}
                  </button>
                )}
                {detail.canAddApprover && (
                  <button type="button" className="ap-secondary ap-btn-inline" disabled={busy} onClick={() => setAddApproverOpen((v) => !v)}>
                    <UserPlus size={16} />
                    {t("approvals.action.addApprover")}
                  </button>
                )}
                {detail.status === "pending" && (
                  <button type="button" className="ap-secondary ap-btn-inline" disabled={busy} onClick={sendReminder}>
                    <Bell size={16} />
                    {t("approvals.action.remind")}
                  </button>
                )}
                {detail.canWithdraw && (
                  <button type="button" className="ap-secondary" disabled={busy} onClick={withdraw}>
                    {t("approvals.action.withdraw")}
                  </button>
                )}
                <button type="button" className="ap-secondary ap-btn-inline" disabled={busy} onClick={runSummarize}>
                  <AgentEntryMark size={16}/>
                  {t("approvals.action.summarize")}
                </button>
              </div>

              {detail.canDecide && (
                <label className="ap-field">
                  <span>{t("approvals.detail.decisionComment")}</span>
                  <input
                    type="text"
                    value={decisionComment}
                    placeholder={t("approvals.detail.decisionCommentPlaceholder")}
                    disabled={busy}
                    onChange={(e) => setDecisionComment(e.target.value)}
                  />
                </label>
              )}

              {returnOpen && (
                <div className="ap-section-box">
                  <label className="ap-field">
                    <span>{t("approvals.detail.returnFeedback")}</span>
                    <textarea
                      value={returnComment}
                      placeholder={t("approvals.detail.returnPlaceholder")}
                      disabled={busy}
                      onChange={(e) => setReturnComment(e.target.value)}
                    />
                  </label>
                  <div className="ap-row">
                    <button type="button" className="ap-primary" disabled={busy || !returnComment.trim()} onClick={submitReturn}>
                      {t("approvals.action.confirmReturn")}
                    </button>
                    <button type="button" onClick={() => setReturnOpen(false)}>
                      {t("approvals.action.cancel")}
                    </button>
                  </div>
                </div>
              )}

              {addApproverOpen && (
                <div className="ap-section-box">
                  <div className="ap-field">
                    <span>{t("approvals.detail.pickApprover")}</span>
                    <PeoplePicker
                      label={t("approvals.detail.pickApprover")}
                      placeholder={t("approvals.detail.pickApproverPlaceholder")}
                      kinds={["person"]}
                      onPick={(entry) => setAddApproverPick({ id: entry.id, name: entry.name })}
                    />
                    {addApproverPick && (
                      <span className="ap-pill" style={{ paddingBlock: 2, paddingInline: "3px 10px" }}>
                        <PersonChip id={addApproverPick.id} name={addApproverPick.name} size={20} />
                      </span>
                    )}
                  </div>
                  <div className="ap-row">
                    <label className="ap-field" style={{ flex: 1 }}>
                      <span>{t("approvals.detail.addPosition")}</span>
                      <SelectControl value={addApproverPos} onChange={(e) => setAddApproverPos(e.target.value as "current_step" | "after_current")}>
                        <option value="after_current">{t("approvals.detail.positionAfter")}</option>
                        <option value="current_step">{t("approvals.detail.positionCurrent")}</option>
                      </SelectControl>
                    </label>
                    <label className="ap-field" style={{ flex: 1 }}>
                      <span>{t("approvals.detail.stepLabel")}</span>
                      <input type="text" value={addApproverLabel} onChange={(e) => setAddApproverLabel(e.target.value)} />
                    </label>
                  </div>
                  <div className="ap-row">
                    <button type="button" className="ap-primary" disabled={busy || !addApproverPick} onClick={submitAddApprover}>
                      {t("approvals.action.addApprover")}
                    </button>
                    <button type="button" onClick={() => setAddApproverOpen(false)}>
                      {t("approvals.action.cancel")}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Secretary Summary Panel */}
          {summary && (
            <section className="ap-secretary">
              <div className="ap-row" style={{ justifyContent: "space-between" }}>
                <h3 className="ap-btn-inline" style={{ margin: 0 }}>
                  <AgentEntryMark size={16}/>
                  {t("approvals.secretary.title")}
                  <span className="ap-pill" data-testid="approvals-ai-badge">{t("approvals.aiDisclosure.badge")}</span>
                </h3>
                <button type="button" aria-label={t("approvals.action.close")} onClick={() => setSummary(null)}>
                  <X size={14} />
                </button>
              </div>
              <p style={{ margin: 0 }}>{summary.summary}</p>
              {summary.risks.length > 0 && (
                <div>
                  <strong>{t("approvals.secretary.risks")}</strong>
                  <ul>
                    {summary.risks.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
              {summary.policyChecks.length > 0 && (
                <div>
                  <strong>{t("approvals.secretary.checks")}</strong>
                  <ul>
                    {summary.policyChecks.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
              {summary.suggestedComment && (
                <div className="ap-row">
                  <small className="ap-muted">{summary.suggestedComment}</small>
                  {detail.canDecide && (
                    <button type="button" className="ap-secondary" onClick={() => setDecisionComment(summary.suggestedComment ?? "")}>
                      {t("approvals.secretary.useComment")}
                    </button>
                  )}
                </div>
              )}
              <small className="ap-muted">{summary.decisionNotice}</small>
            </section>
          )}

          {/* Resubmit Editor */}
          {resubmitOpen && detail.canResubmit && detail.formSchema && (
            <section className="ap-section-box">
              <h3>{t("approvals.detail.resubmitHeading")}</h3>
              <label className="ap-field">
                <span>{t("approvals.new.customTitle")}</span>
                <input type="text" value={resubmitTitle} onChange={(e) => setResubmitTitle(e.target.value)} disabled={busy} />
              </label>
              <FormFieldsInput templateSlug={detail.templateSlug} schema={detail.formSchema} values={resubmitValues} onChange={setResubmitValues} disabled={busy} />
              <label className="ap-field">
                <span>{t("approvals.detail.resubmitNote")}</span>
                <input
                  type="text"
                  value={resubmitNote}
                  placeholder={t("approvals.detail.resubmitNotePlaceholder")}
                  onChange={(e) => setResubmitNote(e.target.value)}
                  disabled={busy}
                />
              </label>
              <div className="ap-row">
                <button type="button" className="ap-primary" disabled={busy} onClick={submitResubmit}>
                  {t("approvals.action.resubmit")}
                </button>
                <button type="button" onClick={() => setResubmitOpen(false)}>
                  {t("approvals.action.cancel")}
                </button>
              </div>
            </section>
          )}

          {/* Submitted Form Values */}
          <section className="ap-section-box">
            <h3>{t("approvals.detail.formHeading")}</h3>
            {detail.formSchema ? (
              <div className="ap-form">
                {detail.formSchema.fields
                  .filter((f) => f.type === "line_items")
                  .map((f) => (
                    <div key={f.id}>
                      <strong>{f.label}</strong>
                      {renderFormValue(f, detail.formValues[f.id])}
                    </div>
                  ))}
                <dl className="ap-dl">
                  {detail.formSchema.fields
                    .filter((f) => f.type !== "line_items")
                    .map((f) => (
                      <div key={f.id}>
                        <dt>{f.label}</dt>
                        <dd>{renderFormValue(f, detail.formValues[f.id])}</dd>
                      </div>
                    ))}
                </dl>
              </div>
            ) : (
              <dl className="ap-dl">
                {Object.entries(detail.formValues).map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{typeof v === "object" ? JSON.stringify(v) : String(v)}</dd>
                  </div>
                ))}
              </dl>
            )}

            {detail.attachments.length > 0 && (
              <div>
                <h4>{t("approvals.detail.files")}</h4>
                <ul>{detail.attachments.map((file, index) => {
                  const name = file.name || t("approvals.detail.file");
                  const version = file.versionNumber;
                  const href = "#/file/" + encodeURIComponent(file.fileId);
                  return <li key={index}>
                    {version ? <a href={href + "?viewSnapshot=1&docVersion=" + version}>
                      {name} · {t("approvals.versionBadge", { version })}
                    </a> : <a href={href}>{name}</a>}
                  </li>;
                })}</ul>
              </div>
            )}

            {detail.copyTo.length > 0 && (
              <div>
                <small className="ap-muted">{t("approvals.preview.copyToList")}</small>
                <div className="ap-chip-row" style={{ marginTop: 4 }}>
                  {detail.copyTo.map((person) => (
                    <span key={person.userId} className="ap-pill" style={{ paddingBlock: 2, paddingInline: "3px 10px" }}>
                      <PersonChip id={person.userId} name={person.name} size={20} />
                    </span>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Discussion Thread */}
          <section className="ap-section-box">
            <h3 className="ap-btn-inline" style={{ margin: 0 }}>
              <MessageSquare size={16} />
              {t("approvals.detail.discussion")}
            </h3>
            <div className="ap-comments">
              {detail.comments.length === 0 && <p className="ap-muted">{t("approvals.detail.noComments")}</p>}
              {detail.comments.map((c) => (
                <div key={c.id} className="ap-comment">
                  <div className="ap-comment-head" style={{ alignItems: "center" }}>
                    <strong className="ap-btn-inline">
                      {c.kind !== "system" && c.authorId ? <PersonChip id={c.authorId} name={c.authorName} size={20} /> : c.authorName}
                      {hasExplicitAiDisclosureText(c.body) && (
                        <> <span className="ap-pill" data-testid="approvals-comment-ai-badge">{t("approvals.aiDisclosure.badge")}</span></>
                      )}
                    </strong>
                    <span>{formatTime(c.createdAt, locale)}</span>
                  </div>
                  <p>{c.body}</p>
                </div>
              ))}
            </div>
            {detail.canComment && (
              <div className="ap-row">
                <input
                  type="text"
                  style={{ flex: 1, height: 36, padding: "0 10px", borderRadius: 8, border: "1px solid var(--ow-color-outline)" }}
                  value={commentText}
                  placeholder={t("approvals.detail.commentPlaceholder")}
                  disabled={busy}
                  onChange={(e) => setCommentText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && commentText.trim()) void postComment();
                  }}
                />
                <button type="button" className="ap-primary ap-btn-inline" disabled={busy || !commentText.trim()} onClick={postComment}>
                  <Send size={16} />
                  {t("approvals.action.postComment")}
                </button>
              </div>
            )}
          </section>
        </div>

        {/* Right Column: Approval Chain History */}
        <aside className="ap-section-box">
          <h3>{t("approvals.detail.chainHeading")}</h3>
          <div className="ap-steps">
            {detail.steps.map((step) => (
              <div key={step.id} className={`ap-step ${step.status === "active" ? "ap-step-active" : ""}`}>
                <div className="ap-step-head">
                  <strong>
                    {step.stepOrder + 1}. {step.label}
                  </strong>
                  <span className={`ap-pill ap-pill-status-${step.status}`}>{t(`approvals.stepStatus.${step.status}`)}</span>
                </div>
                <div className="ap-chip-row">
                  <span className="ap-pill">
                    {step.mode === "all" ? t("approvals.mode.all") : t("approvals.mode.any_one")}
                  </span>
                  {step.assignedUsers.map((u) => (
                    <span key={u.userId} className={`ap-pill ${u.onBehalfOfName ? "ap-pill-delegate" : ""}`} style={{ paddingBlock: 2, paddingInline: "3px 10px" }}>
                      <PersonChip id={u.userId} name={u.name} size={20} />
                      {u.roleName ? ` (${u.roleName})` : ""}
                      {u.onBehalfOfName ? <>{" · "}<OnBehalfOf userId={u.onBehalfOfUserId} name={u.onBehalfOfName} template={onBehalfTemplate} /></> : null}
                    </span>
                  ))}
                </div>
                {step.dueAt && step.status === "active" && (
                  <small className="ap-muted">{t("approvals.detail.dueAt", { date: formatTime(step.dueAt, locale) })}</small>
                )}
                {step.decisions.map((d, idx) => (
                  <div key={idx} className="ap-comment">
                    <div className="ap-comment-head" style={{ alignItems: "center" }}>
                      <strong className="ap-btn-inline">
                        <PersonChip id={d.userId} name={d.userName ?? d.userId} size={20} />
                        {d.onBehalfOfName ? <>{" ("}<OnBehalfOf userId={d.onBehalfOfUserId} name={d.onBehalfOfName} template={onBehalfTemplate} />{")"}</> : null}
                      </strong>
                      <span>{formatTime(d.decidedAt, locale)}</span>
                    </div>
                    <div className="ap-chip-row">
                      <span className={`ap-pill ap-pill-status-${d.decision}`}>{t(`approvals.status.${d.decision}`)}</span>
                      {d.decidedByAgent && (
                        <span className="ap-pill ap-pill-delegate" data-testid="approvals-agent-decision-badge">
                          {t("approvals.detail.decidedByAgent", { name: d.decidedByAgent.name })}
                        </span>
                      )}
                    </div>
                    {d.comment && <p>{d.comment}</p>}
                  </div>
                ))}
                {step.notes && step.notes.length > 0 && (
                  <small className="ap-muted">{step.notes.join(" · ")}</small>
                )}
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
