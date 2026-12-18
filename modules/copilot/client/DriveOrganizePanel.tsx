import { useState } from "react";
import { ReadOnlyAnswer } from "./Answer";
import type { DriveOrganizeApplyResult, DriveOrganizePlan } from "@open-workspace/core/drive-ai";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { filesChanged } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { capability } from "./availability";

/*
 * AI-assisted Drive organization panel (BP32; DRV-BP-003):
 *   - Step 1: Preview proposes new folders, file moves and classification labels without modifying anything.
 *   - Step 2: Explicit user review & confirmation applies only the checked items and refreshes Drive.
 */

export interface OrganizeTarget {
  folderId: string | null;
  folderName?: string;
  fileIds?: string[];
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DriveOrganizePanel({ target, unavailableReason, onClose }: {
  target: OrganizeTarget;
  unavailableReason?: string;
  onClose(): void;
}) {
  const t = useT();
  const [instructions, setInstructions] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [plan, setPlan] = useState<DriveOrganizePlan>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [applied, setApplied] = useState<DriveOrganizeApplyResult>();
  const [error, setError] = useState<string>();

  async function preview() {
    setPreviewing(true);
    setError(undefined);
    setApplied(undefined);
    try {
      const result = await callCapability<DriveOrganizePlan>(capability("drive.ai.organize.preview"), {
        ...(target.fileIds?.length ? { fileIds: target.fileIds } : { folderId: target.folderId }),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      });
      setPlan(result);
      setSelected(new Set(result.actions.map((action) => action.fileId)));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPreviewing(false);
    }
  }

  async function apply() {
    if (!plan || !selected.size) return;
    setApplying(true);
    setError(undefined);
    try {
      const result = await callCapability<DriveOrganizeApplyResult>(capability("drive.ai.organize.apply"), {
        planId: plan.planId,
        confirm: true,
        selectedFileIds: [...selected],
      });
      setApplied(result);
      setPlan(undefined);
      filesChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setApplying(false);
    }
  }

  function toggleFile(fileId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  }

  return <section className="cp-plan" aria-label={t("copilot.driveOrganize.title")}>
    <h2 className="cp-plan-title">{t("copilot.driveOrganize.title")}</h2>
    <p className="cp-plan-note">
      {target.fileIds?.length
        ? t("copilot.driveOrganize.scopeFiles", { count: target.fileIds.length })
        : t("copilot.driveOrganize.scopeFolder", { name: target.folderName || t("copilot.driveOrganize.myFiles") })}
    </p>
    <form className="cp-drive-form" onSubmit={(event) => { event.preventDefault(); void preview(); }}>
      <label className="cp-drive-label" htmlFor="cp-organize-instructions">{t("copilot.driveOrganize.instructionsLabel")}</label>
      <textarea id="cp-organize-instructions" className="cp-drive-textarea" rows={2} value={instructions}
        disabled={previewing || applying || Boolean(unavailableReason)}
        placeholder={t("copilot.driveOrganize.instructionsPlaceholder")}
        onChange={(event) => setInstructions(event.target.value)}/>
      {unavailableReason && <p className="cp-plan-note">{unavailableReason}</p>}
      <div className="cp-plan-actions">
        <button type="submit" className="cp-chip cp-plan-approve" disabled={previewing || applying || Boolean(unavailableReason)}>
          {t("copilot.driveOrganize.preview")}
        </button>
        <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
      </div>
    </form>

    {previewing && <p role="status">{t("copilot.driveOrganize.previewing")}</p>}

    {plan && <article className="cp-spoken-card" aria-label={t("copilot.driveOrganize.previewCard")}>
      <div className="cp-drive-answer"><ReadOnlyAnswer text={plan.summary}/></div>
      {plan.newFolders.length > 0 && <div className="cp-drive-subblock">
        <p className="cp-plan-note">{t("copilot.driveOrganize.newFolders")}</p>
        <ul className="cp-spoken-sections">
          {plan.newFolders.map((folder) => <li key={folder.tempId}><UserText>{folder.name}</UserText></li>)}
        </ul>
      </div>}
      {plan.actions.length > 0 ? <ul className="cp-organize-list" aria-label={t("copilot.driveOrganize.proposedActions")}>
        {plan.actions.map((action) => <li key={action.fileId} className="cp-organize-item">
          <label className="cp-drive-check">
            <input type="checkbox" checked={selected.has(action.fileId)} disabled={applying}
              onChange={() => toggleFile(action.fileId)}/>
            <span className="cp-organize-detail">
              <strong><UserText>{action.fileName}</UserText></strong>
              {action.targetFolderName && <small>{t("copilot.driveOrganize.moveTo", { folder: action.targetFolderName })}</small>}
              {action.labelName && <small>{t("copilot.driveOrganize.applyLabel", { label: action.labelName })}</small>}
              <small><UserText>{action.reason}</UserText></small>
            </span>
          </label>
        </li>)}
      </ul> : <p className="cp-plan-note">{t("copilot.driveOrganize.noActions")}</p>}
      {plan.skipped.length > 0 && <p className="cp-plan-note">{t("copilot.driveOrganize.skippedCount", { count: plan.skipped.length })}</p>}
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip cp-plan-approve" disabled={applying || selected.size === 0} onClick={() => void apply()}>
          {t("copilot.driveOrganize.apply")}
        </button>
        <button type="button" className="cp-chip" disabled={applying} onClick={() => setPlan(undefined)}>
          {t("copilot.driveOrganize.cancel")}
        </button>
      </div>
    </article>}

    {applied && <article className="cp-spoken-card" role="status" aria-label={t("copilot.driveOrganize.appliedCard")}>
      <p className="cp-drive-answer">
        {t("copilot.driveOrganize.appliedSummary", {
          moved: applied.moved.length,
          folders: applied.createdFolders.length,
          labeled: applied.labeled.length,
        })}
      </p>
      {applied.skipped.length > 0 && <p className="cp-plan-note">{t("copilot.driveOrganize.skippedCount", { count: applied.skipped.length })}</p>}
    </article>}

    {error && <p role="alert" className="cp-plan-error">{error}</p>}
  </section>;
}
