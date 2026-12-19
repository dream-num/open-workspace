import { useCallback, useEffect, useRef, useState } from "react";
import type { DriveApprovalPolicy, FileApprovalStepView, FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate, isContainer, type WorkspaceFile } from "@open-workspace/client-core/model";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, CircleCheck, History, Lock, ShieldCheck } from "@open-workspace/client-core/ui/icons";

function InlinePerson({ text, userId, name, size = 18 }: { text: string; userId?: string; name?: string; size?: number }) {
  const [before, after = ""] = text.split("\u0000");
  return <>{before}{userId ? <PersonChip id={userId} name={name} size={size}/> : name}{after}</>;
}

function StepApprovers({ step }: { step: FileApprovalStepView }) {
  if (step.resolvedUsers?.length) {
    const showGroupLabel = step.targetKind !== "user" && Boolean(step.targetLabel);
    return <>
      {showGroupLabel && <span className="dr-approval-step-group"><UserText>{step.targetLabel!}</UserText></span>}
      <span className="dr-approval-step-chips">
        {step.resolvedUsers.map((user) => (
          <PersonChip key={user.id} id={user.id} name={user.name} size={18}/>
        ))}
      </span>
    </>;
  }
  if (step.targetKind !== "external" && step.resolvedUserIds?.length) {
    const showGroupLabel = step.targetKind !== "user" && Boolean(step.targetLabel);
    return <>
      {showGroupLabel && <span className="dr-approval-step-group"><UserText>{step.targetLabel!}</UserText></span>}
      <span className="dr-approval-step-chips">
        {step.resolvedUserIds.map((uid) => (
          <PersonChip
            key={uid}
            id={uid}
            name={step.targetKind === "user" && step.resolvedUserIds.length === 1 ? step.targetLabel : undefined}
            size={18}
          />
        ))}
      </span>
    </>;
  }
  if (step.targetKind === "user" && step.targetId) {
    return <PersonChip id={step.targetId} name={step.targetLabel} size={18}/>;
  }
  return <UserText>{step.targetLabel || step.targetId || ""}</UserText>;
}

export interface FileApprovalsPanelProps {
  file: WorkspaceFile;
  canEdit: boolean;
  policy?: DriveApprovalPolicy;
  refreshToken?: number;
  onRequestApproval: () => void;
  onChanged: () => void;
}

export function FileApprovalsPanel({ file, canEdit, policy, refreshToken, onRequestApproval, onChanged }: FileApprovalsPanelProps) {
  const t = useT();
  const locale = useLocale();
  const [data, setData] = useState<FileVersionsAndApprovals>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [unlockReason, setUnlockReason] = useState("");
  const [comments, setComments] = useState<Record<string, string>>({});
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    if (isContainer(file.kind)) { setLoading(false); return; }
    try {
      const res = await callCapability<FileVersionsAndApprovals>("drive.file.versions", { id: file.id });
      if (!mountedRef.current || seq !== seqRef.current) return;
      setData(res);
    } catch (err) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError(t(errorText(err)));
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, [file.id, file.kind, t]);

  useEffect(() => { void refresh(); }, [refresh, refreshToken]);

  if (isContainer(file.kind)) return null;

  const when = (time?: number) => time ? displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" }) : "—";
  const canRequest = canEdit && !file.source && (policy?.requestAllowed !== false);

  async function handleUnlock() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await callCapability("drive.file.unlock", {
        id: file.id,
        ...(unlockReason.trim() ? { reason: unlockReason.trim() } : {}),
      });
      setUnlockReason("");
      setStatus(t("drive.approvals.unlockedNotice"));
      await refresh();
      onChanged();
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  async function handleLock() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await callCapability("drive.file.lock", { id: file.id });
      setStatus(t("drive.approvals.lockedNotice"));
      await refresh();
      onChanged();
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  async function handleDecide(approvalId: string, decision: "approved" | "declined", stepId?: string, expectedVersion?: number) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const comment = comments[approvalId]?.trim();
      await callCapability("drive.approval.decide", {
        id: approvalId,
        decision,
        ...(comment ? { comment } : {}),
        ...(stepId ? { stepId } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      setComments((prev) => ({ ...prev, [approvalId]: "" }));
      setStatus(t(decision === "approved" ? "drive.approvals.approvedNotice" : "drive.approvals.declinedNotice"));
      await refresh();
      onChanged();
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel(approvalId: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await callCapability("drive.approval.cancel", { id: approvalId });
      setStatus(t("drive.approvals.cancelledNotice"));
      await refresh();
      onChanged();
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  const lock = data?.lock;
  const lockLabel = lock?.lockReason === "approved"
    ? t("drive.approvals.lockReason.approved")
    : lock?.lockReason === "pending_approval"
      ? t("drive.approvals.lockReason.pending")
      : t("drive.approvals.lockReason.manual");

  return <section className="dr-approvals-panel" aria-label={t("drive.approvals.heading")}>
    <div className="dr-approvals-head">
      <h3><ShieldCheck size={16}/>{t("drive.approvals.heading")}</h3>
      <div className="dr-approvals-head-actions">
        {canEdit && !lock?.locked && !file.source && (
          <button type="button" className="text-button" disabled={busy} onClick={() => void handleLock()}>
            {t("drive.approvals.lockFile")}
          </button>
        )}
        {canEdit && !file.source && (
          <button type="button" className="text-button" disabled={busy || !canRequest}
            title={!canRequest ? (policy?.requestReason ?? t("drive.approvals.requestDisabled")) : undefined}
            onClick={onRequestApproval}>
            {t("drive.approvals.requestAction")}
          </button>
        )}
      </div>
    </div>

    {error && <p className="dr-labels-error" role="alert">{error}</p>}
    {status && <p className="dr-labels-status" role="status">{status}</p>}

    {loading && <LoadingBar label={t("drive.approvals.loading")}/>}

    {lock?.locked && <div className="dr-approval-lock-banner" role="status">
      <div className="dr-approval-lock-info">
        <Lock size={16}/>
        <div>
          <strong>{lockLabel}</strong>
          {(lock.lockedBy || lock.lockedByName) && (
            <p className="dr-approval-person-line">
              <InlinePerson
                text={t("drive.approvals.lockedByAt", { who: "\u0000", when: when(lock.lockedAt) })}
                userId={lock.lockedBy}
                name={lock.lockedByName}
                size={18}
              />
            </p>
          )}
          {lock.note && <p><UserText>{lock.note}</UserText></p>}
        </div>
      </div>
      {canEdit && <div className="dr-approval-unlock-bar">
        <input type="text" aria-label={t("drive.approvals.unlockReason")} placeholder={t("drive.approvals.unlockReasonPlaceholder")}
          value={unlockReason} onChange={(e) => setUnlockReason(e.target.value)}/>
        <button type="button" className="primary" disabled={busy} onClick={() => void handleUnlock()}>
          {t("drive.approvals.unlockFile")}
        </button>
      </div>}
    </div>}

    {data && data.approvals.length === 0 && <p className="dr-labels-empty">{t("drive.approvals.none")}</p>}

    {data && data.approvals.length > 0 && <ul className="dr-approval-list">
      {data.approvals.map((approval) => <li key={approval.id} className="dr-approval-card">
        <div className="dr-approval-card-head">
          <span className={`dr-approval-status dr-approval-status-${approval.status}`}>
            {t(`drive.approvals.status.${approval.status}`)}
          </span>
          <span className="dr-approval-meta">
            {t("drive.approvals.versionTag", { version: String(approval.versionNumber) })}
            {" · "}
            {t(`drive.approvals.modeShort.${approval.mode}`)}
          </span>
        </div>
        {approval.requestedBy && (
          <p className="dr-approval-requester">
            <InlinePerson
              text={t("drive.approvals.requestedBy", { who: "\u0000" })}
              userId={approval.requestedBy}
              name={approval.requestedByName}
              size={18}
            />
          </p>
        )}
        {approval.resetCount > 0 && (
          <p className="dr-approval-reset-note">{t("drive.approvals.resetNotice", { count: String(approval.resetCount), version: String(approval.versionNumber) })}</p>
        )}
        {approval.message && <p className="dr-approval-message"><UserText>{approval.message}</UserText></p>}
        {approval.approvalSummary && (
          <p className="dr-approval-stamp"><CircleCheck size={14}/><span><UserText>{approval.approvalSummary}</UserText></span></p>
        )}
        <ol className="dr-approval-steps">
          {approval.steps.map((step) => <li key={step.id} className="dr-approval-step">
            <span className="dr-approval-step-who">
              {approval.mode === "sequential" ? `${step.stepOrder + 1}. ` : ""}
              <StepApprovers step={step}/>
            </span>
            <span className={`dr-approval-decision dr-approval-decision-${step.decision}`}>
              {t(`drive.approvals.step.${step.decision}`)}
            </span>
            {step.decidedBy && step.targetKind !== "user" && (
              <span className="dr-approval-step-decider">
                <InlinePerson
                  text={t("drive.approvals.decidedBy", { who: "\u0000" })}
                  userId={step.decidedBy}
                  name={step.decidedByName}
                  size={16}
                />
              </span>
            )}
            {step.comment && <span className="dr-approval-step-comment">“<UserText>{step.comment}</UserText>”</span>}
          </li>)}
        </ol>

        {approval.canDecide && <div className="dr-approval-decide-bar">
          <input type="text" aria-label={t("drive.approvals.comment")} placeholder={t("drive.approvals.commentPlaceholder")}
            value={comments[approval.id] ?? ""} onChange={(e) => setComments((prev) => ({ ...prev, [approval.id]: e.target.value }))}/>
          <div className="dr-approval-decide-buttons">
            <button type="button" className="primary" disabled={busy}
              onClick={() => void handleDecide(approval.id, "approved", approval.actionableStepIds?.[0], approval.versionNumber)}>
              <Check size={14}/>{t("drive.approvals.approve")}
            </button>
            <button type="button" className="text-button" disabled={busy}
              onClick={() => void handleDecide(approval.id, "declined", approval.actionableStepIds?.[0], approval.versionNumber)}>
              {t("drive.approvals.decline")}
            </button>
          </div>
        </div>}

        {approval.canCancel && approval.status === "pending" && <div className="dr-approval-cancel-bar">
          <button type="button" className="text-button" disabled={busy} onClick={() => void handleCancel(approval.id)}>
            {t("drive.approvals.cancelRequest")}
          </button>
        </div>}
      </li>)}
    </ul>}

    {data && data.versions.length > 0 && <div className="dr-versions-section">
      <h4><History size={16}/>{t("drive.approvals.versionHistory")}</h4>
      <ul className="dr-versions-list">
        {data.versions.map((ver) => {
          const collabMatch = ver.note ? /\bcollab:(\d+)\b/.exec(ver.note) : null;
          const displayNote = ver.note
            ? ver.note.replace(/\bcollab:\d+\s*(?:·\s*)?/, "").trim()
            : "";
          const params = new URLSearchParams({
            viewSnapshot: "1",
            docVersion: String(ver.versionNumber),
            revision: String(ver.contentRevision),
          });
          if (collabMatch?.[1]) params.set("nativeRevision", collabMatch[1]);
          const snapshotHref = `#/file/${encodeURIComponent(file.id)}?${params.toString()}`;
          return <li key={ver.id} className="dr-version-item">
            <div className="dr-version-head">
              <strong>{t("drive.approvals.versionTag", { version: String(ver.versionNumber) })}</strong>
              <span className="dr-version-meta">
                {ver.createdBy
                  ? <><PersonChip id={ver.createdBy} name={ver.createdByName} size={16}/>{" · "}</>
                  : ver.createdByName ? `${ver.createdByName} · ` : ""}
                {when(ver.createdAt)}
                {displayNote ? ` · ${displayNote}` : ""}
              </span>
              <a
                className="dr-version-open-link"
                href={snapshotHref}
                data-testid={`drive-version-open-${ver.versionNumber}`}
              >
                {t("drive.approvals.viewVersion")}
              </a>
            </div>
            {ver.approvals.map((stamp) => (
              <div key={stamp.approvalId} className="dr-approval-stamp">
                <CircleCheck size={14}/><span><UserText>{stamp.summary}</UserText></span>
              </div>
            ))}
          </li>;
        })}
      </ul>
    </div>}
  </section>;
}
