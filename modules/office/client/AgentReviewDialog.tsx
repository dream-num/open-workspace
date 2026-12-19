import { useCallback, useEffect, useId, useState } from "react";
import {
  officeReviewCapabilities as ids, type DocumentReviewSetting, type DocumentWorktree, type WorktreeParty, type WorktreeStep,
} from "@open-workspace/core/office-review";
import { DRIVE_FILE_TARGET_KIND, pendingChangeCapabilities as pcIds, type PendingChangeView } from "@open-workspace/core/pending-changes";
import { formatStorageBytes } from "@open-workspace/core/storage-quota";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { MergeReview } from "./MergeReview";
import "./settings.css";

/*
 * File › Agent changes: the document's strict "Agent changes need review" switch (BP60 Part N / AP5; AGP-050 to
 * AGP-053) and its worktrees, showing server-computed facts, provenance ("Suggested by content"), sibling-merge
 * conflicts, storage size, and one-click Confirm (gated by mandatory View details / Review changes on high-impact
 * changes).
 */

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const limits = { not_offered: "office.review.limitOrganization", kind: "office.review.limitPdf", service: "office.review.limitService" } as const;
const states = { written: "office.review.stateWritten", submitted: "office.review.stateSubmitted", merged: "office.review.stateMerged", discarded: "office.review.stateDiscarded" } as const;

export function AgentReviewDialog({ file, onClose }: EditorDialogProps) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const [setting, setSetting] = useState<DocumentReviewSetting>();
  const [worktrees, setWorktrees] = useState<DocumentWorktree[]>();
  const [pendingByWorktree, setPendingByWorktree] = useState<Map<string, PendingChangeView>>(new Map());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** The switch as the person just set it, shown while the server keeps it; what the server answers replaces it. */
  const [asked, setAsked] = useState<boolean>();
  /** The submitted worktree whose merge the reviewer looks at, in the dialog's place (MergeReview.tsx). */
  const [reviewing, setReviewing] = useState<DocumentWorktree>();

  const load = useCallback(async () => {
    const read = await callCapability<DocumentReviewSetting>(ids.get, { id: file.id });
    setSetting(read);
    // The worktrees are listed only where the organization offers them; elsewhere there are none to show.
    if (read.limit?.code === "not_offered") { setWorktrees(undefined); return; }
    try {
      const list = await callCapability<DocumentWorktree[]>(ids.list, { id: file.id });
      setWorktrees(list);
      const pending = await callCapability<{ items: PendingChangeView[] }>(pcIds.list, {
        targetKind: DRIVE_FILE_TARGET_KIND,
        targetId: file.id,
        statuses: ["pending", "changes_requested"],
      }).catch(() => ({ items: [] as PendingChangeView[] }));
      const map = new Map<string, PendingChangeView>();
      for (const item of pending.items) {
        if (item.worktreeId) map.set(item.worktreeId, item);
      }
      setPendingByWorktree(map);
    } catch (cause) {
      if (!(cause instanceof CapabilityRefusal) || cause.code !== "not_enabled") throw cause;
      setWorktrees(undefined);
    }
  }, [file.id]);
  useEffect(() => {
    let active = true;
    load().catch((cause) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [load]);

  /** One change, then the dialog shows what the server keeps: the answer alone could be stale beside the list. */
  async function change(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
      await load();
    } catch (cause) {
      setError(cause instanceof CapabilityRefusal && cause.code === "conflict" ? t("office.review.conflict") : messageOf(cause));
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }
  const toggle = async (enabled: boolean) => {
    if (busy) return;
    setAsked(enabled);
    try { await change(() => callCapability(ids.update, { id: file.id, expectedVersion: setting!.version, enabled })); } finally { setAsked(undefined); }
  };
  const act = (capability: string, worktree: string, more: object = {}) => change(() => callCapability(capability, { id: file.id, worktree, ...more }));
  const discardWorktree = (worktree: DocumentWorktree, pending?: PendingChangeView) =>
    pending ? change(() => callCapability(pcIds.discard, { id: pending.id })) : act(ids.discard, worktree.id);
  const confirmPending = (pending: PendingChangeView) => change(async () => {
    const res = await callCapability<{ status: "confirmed" | "conflict"; conflictMessage?: string }>(pcIds.confirm, {
      id: pending.id,
      fromCard: !pending.detailOpenedAt,
    });
    if (res.status === "conflict") {
      const target = worktrees?.find((w) => w.id === pending.worktreeId);
      if (target) setReviewing(target);
      throw new Error(res.conflictMessage || t("office.review.reviewConflict"));
    }
  });

  const who = (party: WorktreeParty) => party.app ? t("office.review.through", { name: party.name, app: party.app.name })
    : party.agent ? t("office.review.through", { name: party.name, app: party.agent.name }) : party.name;
  const step = (done: WorktreeStep | undefined) => done ? t("office.review.step", { who: who(done.by), when: formatWhen(done.at, locale) }) : t("office.review.none");
  // Turning it off is always possible for whoever manages the document; turning it on needs somewhere to keep the changes.
  const locked = !setting?.canChange || (Boolean(setting.limit) && !setting.enabled);
  const reason = setting?.limit && !setting.enabled ? t(limits[setting.limit.code]) : setting && !setting.canChange ? t("office.review.ownerOnly") : "";

  if (reviewing) {
    return <MergeReview file={file} worktree={reviewing} pendingChange={pendingByWorktree.get(reviewing.id)} who={who(reviewing.written.by)} onClose={onClose}
      onBack={() => setReviewing(undefined)} onDone={() => { setReviewing(undefined); void load().catch((cause) => setError(messageOf(cause))); }}/>;
  }
  return <Dialog className="office-settings office-review" title={t("office.review.title")} onClose={onClose}>
    {!setting && !error && <LoadingBar label={t("office.review.loading")}/>}
    {setting && <>
      <div className="office-settings-field office-settings-check">
        <input id={`${id}-enabled`} type="checkbox" checked={asked ?? setting.enabled} disabled={locked || busy} aria-describedby={`${id}-help ${id}-reason`}
          onChange={(event) => { void toggle(event.target.checked); }}/>
        <label htmlFor={`${id}-enabled`}>{t("office.review.enabled")}</label>
        <span className="office-settings-help office-settings-limit" id={`${id}-help`}>{t("office.review.help")}</span>
        {reason && <span className="office-settings-limit" id={`${id}-reason`}>{reason}</span>}
        {setting.unattributed && <span className="office-settings-limit" role="note">{t("office.review.local")}</span>}
      </div>
      {worktrees && <section aria-labelledby={`${id}-worktrees`}>
        <h3 id={`${id}-worktrees`}>{t("office.review.worktrees")}</h3>
        {!worktrees.length && <p className="office-settings-help">{t("office.review.noWorktrees")}</p>}
        {worktrees.length > 0 && <div className="office-review-table-wrap"><table className="office-review-list">
          <thead><tr>
            <th scope="col">{t("office.review.state")}</th><th scope="col">{t("office.review.wrote")}</th><th scope="col">{t("office.review.reviewed")}</th>
            <th scope="col">{t("office.review.merged")}</th><th scope="col">{t("office.review.actions")}</th>
          </tr></thead>
          <tbody>{worktrees.map((worktree) => {
            const pending = pendingByWorktree.get(worktree.id);
            const canOneClickConfirm = Boolean(pending && worktree.canMerge && (!pending.requiresDetailReview || pending.detailOpenedAt !== undefined));
            return <tr key={worktree.id}>
              <td>
                <div><span className={`office-review-state office-review-state-${worktree.state}`}>{t(states[worktree.state])}</span></div>
                {worktree.storageBytes !== undefined && worktree.storageBytes > 0 && <div className="office-review-meta">{formatStorageBytes(worktree.storageBytes)}</div>}
                {worktree.siblingConflict && <div className="office-review-badge office-review-badge-warn">{t("office.review.siblingConflict")}</div>}
                {pending?.provenance.suggestedByContent && <div className="office-review-badge office-review-badge-warn">{t("office.review.suggestedByContent")}</div>}
                {pending && pending.computedFacts.summaryLines.length > 0 && <div className="office-review-meta">{pending.computedFacts.summaryLines.slice(0, 2).join(" · ")}</div>}
              </td>
              <td>{step(worktree.written)}</td>
              <td>{worktree.reviewed ? `${step(worktree.reviewed)} · ${t(worktree.reviewed.decision === "approved" ? "office.review.approved" : "office.review.changesRequested")}` : t("office.review.none")}</td>
              <td>{step(worktree.merged)}</td>
              <td><div className="office-review-actions">
                {worktree.state === "written" && worktree.canRead && <button type="button" className="secondary" disabled={busy}
                  onClick={() => { location.hash = `#/file/${file.id}/worktree/${encodeURIComponent(worktree.id)}`; location.reload(); }}>{t("office.review.join")}</button>}
                {worktree.state === "written" && !worktree.canRead && <>
                  <button type="button" className="secondary" disabled title={t("office.review.openHidden")} aria-describedby={`${id}-closed-${worktree.id}`}>{t("office.review.join")}</button>
                  <span className="office-settings-limit" id={`${id}-closed-${worktree.id}`}>{t("office.review.openHidden")}</span>
                </>}
                {worktree.canSubmit && <button type="button" className="secondary" disabled={busy} onClick={() => { void act(ids.submit, worktree.id); }}>{t("office.review.submit")}</button>}
                {canOneClickConfirm && pending && <button type="button" className="primary" disabled={busy} onClick={() => { void confirmPending(pending); }}>{t("office.review.confirm")}</button>}
                {worktree.state === "submitted" && worktree.canPreview && <button type="button" className={worktree.canMerge && !canOneClickConfirm ? "primary" : "secondary"} disabled={busy}
                  onClick={() => setReviewing(worktree)}>{t("office.review.review")}</button>}
                {worktree.state === "submitted" && !worktree.canPreview && <>
                  <button type="button" className="secondary" disabled title={t("office.review.reviewHidden")} aria-describedby={`${id}-hidden-${worktree.id}`}>{t("office.review.review")}</button>
                  <span className="office-settings-limit" id={`${id}-hidden-${worktree.id}`}>{t("office.review.reviewHidden")}</span>
                </>}
                {pending?.requiresDetailReview && !pending.detailOpenedAt && worktree.canMerge && <span className="office-settings-limit">{t("office.review.detailsRequired")}</span>}
                {worktree.canDiscard && <button type="button" className="text-button" disabled={busy} onClick={() => { void discardWorktree(worktree, pending); }}>{t("office.review.discard")}</button>}
              </div></td>
            </tr>;
          })}</tbody>
        </table></div>}
      </section>}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Dialog>;
}
