import { useEffect, useState } from "react";
import type { LabelDefinition } from "@open-workspace/core/document-management";
import {
  drivePublishOperations,
  normalizeTeamDriveGovernance,
  teamDriveGovernanceOperations,
  teamDriveOperations,
  type DrivePublishSubmission,
  type TeamDrive,
  type TeamDriveGovernance,
} from "@open-workspace/core/team-drives";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CircleCheck, Lock, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";

export interface PublishToDriveModalProps {
  file: WorkspaceFile;
  onClose: () => void;
  onSubmitted?: (submission: DrivePublishSubmission) => void;
}

export default function PublishToDriveModal({ file, onClose, onSubmitted }: PublishToDriveModalProps) {
  const t = useT();
  const [drives, setDrives] = useState<TeamDrive[]>();
  const [labels, setLabels] = useState<LabelDefinition[]>([]);
  const [targetDriveId, setTargetDriveId] = useState("");
  const [labelId, setLabelId] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState<DrivePublishSubmission>();

  useEffect(() => {
    let active = true;
    callCapability<TeamDrive[]>(teamDriveOperations.list.id, {})
      .then((list) => {
        if (!active) return;
        const eligible = (list ?? [])
          .filter((drive) => drive.governance?.publishApproval?.enabled === true || drive.role === "manager")
          .sort((left, right) => {
            const leftEnabled = left.governance?.publishApproval?.enabled === true ? 0 : 1;
            const rightEnabled = right.governance?.publishApproval?.enabled === true ? 0 : 1;
            return leftEnabled - rightEnabled || left.name.localeCompare(right.name);
          });
        setDrives(eligible);
        if (eligible.length > 0) {
          const initial = eligible[0];
          setTargetDriveId(initial.id);
          setLabelId(initial.governance?.publishApproval?.defaultLabelId ?? "");
        }
      })
      .catch((err) => {
        if (active) {
          setDrives([]);
          setError(t(errorText(err)));
        }
      });

    callCapability<LabelDefinition[]>("drive.label.definition.list", {})
      .then((defs) => {
        if (active) setLabels((defs ?? []).filter((entry) => entry.state === "active"));
      })
      .catch(() => {
        if (active) setLabels([]);
      });

    return () => { active = false; };
  }, [t]);

  const selectedDrive = drives?.find((drive) => drive.id === targetDriveId);

  useEffect(() => {
    if (!selectedDrive || selectedDrive.governance) return;
    let active = true;
    callCapability<{ id: string; governance: TeamDriveGovernance }>(
      teamDriveGovernanceOperations.get.id,
      { id: selectedDrive.id },
    )
      .then((res) => {
        if (!active) return;
        const normalized = normalizeTeamDriveGovernance(res.governance);
        setDrives((current) => current?.map((entry) => entry.id === selectedDrive.id
          ? { ...entry, governance: normalized }
          : entry));
        if (normalized.publishApproval.defaultLabelId) {
          setLabelId((current) => current || normalized.publishApproval.defaultLabelId || "");
        }
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [selectedDrive]);

  const publishPolicy = selectedDrive
    ? normalizeTeamDriveGovernance(selectedDrive.governance).publishApproval
    : undefined;

  function handleSelectDrive(nextDriveId: string) {
    setTargetDriveId(nextDriveId);
    setError("");
    const nextDrive = drives?.find((entry) => entry.id === nextDriveId);
    setLabelId(nextDrive?.governance?.publishApproval?.defaultLabelId ?? "");
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!targetDriveId) {
      setError(t("drive.publish.errorSelectDrive"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const trimmedNote = note.trim();
      const result = await callCapability<DrivePublishSubmission>(drivePublishOperations.request.id, {
        sourceFileId: file.id,
        targetDriveId,
        ...(labelId ? { labelId } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      setSubmitted(result);
      onSubmitted?.(result);
    } catch (err) {
      setError(t(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return <Modal className="dr-publish-modal" labelledBy="dr-publish-modal-title" onClose={onClose}>
    <h2 id="dr-publish-modal-title">{t("drive.publish.title")}</h2>
    <p className="dr-approval-subtitle"><UserText>{file.name}</UserText></p>
    {error && <p className="dr-labels-error" role="alert">{error}</p>}

    {submitted ? (
      <div className="dr-publish-success" role="status">
        <div className="dr-publish-success-head">
          <CircleCheck size={20}/>
          <strong>
            {t("drive.publish.submittedSummary", {
              approved: submitted.approvedCount,
              required: submitted.requiredApprovals,
            })}
          </strong>
        </div>
        <p>{t("drive.publish.submittedTarget", { drive: submitted.targetDriveName })}</p>
        <p>
          <a
            className="dr-publish-link"
            href={`#/requests/${encodeURIComponent(submitted.requestId)}`}
            onClick={onClose}
          >
            {t("drive.publish.viewRequest")}
          </a>
        </p>
        <div className="dialog-actions">
          <button type="button" className="primary" onClick={onClose}>{t("drive.close")}</button>
        </div>
      </div>
    ) : !drives ? (
      <>
        <LoadingBar label={t("drive.publish.loading")}/>
        <div className="dialog-actions">
          <button type="button" className="text-button" onClick={onClose}>{t("drive.close")}</button>
        </div>
      </>
    ) : drives.length === 0 ? (
      <>
        <p className="dr-labels-empty">{t("drive.publish.empty")}</p>
        <div className="dialog-actions">
          <button type="button" className="text-button" onClick={onClose}>{t("drive.close")}</button>
        </div>
      </>
    ) : (
      <form className="dr-approval-form" onSubmit={(event) => void handleSubmit(event)}>
        <label className="dr-labels-field">
          <span>{t("drive.publish.targetDrive")}</span>
          <SelectControl
            aria-label={t("drive.publish.targetDrive")}
            value={targetDriveId}
            disabled={busy}
            onChange={(event) => handleSelectDrive(event.target.value)}
          >
            <option value="">{t("drive.publish.selectDrivePlaceholder")}</option>
            {drives.map((drive) => (
              <option key={drive.id} value={drive.id}>{drive.name}</option>
            ))}
          </SelectControl>
        </label>

        {publishPolicy && (
          <div className="dr-publish-policy">
            <p className="dr-publish-policy-row">
              <ShieldCheck size={16}/>
              <span>{t("drive.publish.requiredApprovals", { count: publishPolicy.requiredApprovals })}</span>
            </p>
            <p className="dr-publish-policy-row">
              <Lock size={16}/>
              <span>{t(publishPolicy.lockOnPublish ? "drive.publish.autoLockOn" : "drive.publish.autoLockOff")}</span>
            </p>
            {!publishPolicy.enabled && (
              <p className="dr-approval-hint">{t("drive.publish.notEnabledHint")}</p>
            )}
          </div>
        )}

        <label className="dr-labels-field">
          <span>{t("drive.publish.label")}</span>
          <SelectControl
            aria-label={t("drive.publish.label")}
            value={labelId}
            disabled={busy}
            onChange={(event) => setLabelId(event.target.value)}
          >
            <option value="">{t("drive.publish.noLabel")}</option>
            {labels.map((labelDef) => (
              <option key={labelDef.id} value={labelDef.id}>{labelDef.name}</option>
            ))}
          </SelectControl>
        </label>

        <label className="dr-labels-field">
          <span>{t("drive.publish.note")}</span>
          <textarea
            rows={3}
            maxLength={500}
            aria-label={t("drive.publish.note")}
            placeholder={t("drive.publish.notePlaceholder")}
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>

        <div className="dialog-actions">
          <button type="button" className="text-button" disabled={busy} onClick={onClose}>
            {t("drive.approvals.cancel")}
          </button>
          <button type="submit" className="primary" disabled={busy || !targetDriveId}>
            {t(busy ? "drive.publish.submitting" : "drive.publish.submit")}
          </button>
        </div>
      </form>
    )}
  </Modal>;
}
