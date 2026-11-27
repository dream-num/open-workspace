import { useCallback, useEffect, useId, useState } from "react";
import {
  officeReviewCapabilities as ids, type DocumentReviewSetting, type DocumentWorktree, type WorktreeParty, type WorktreeStep,
} from "@open-workspace/core/office-review";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { MergeReview } from "./MergeReview";
import "./settings.css";

/*
 * File › Agent changes: the document's "Agent changes need review" (AP5; AGP-050 to AGP-053) and its worktrees, with
 * who wrote, who reviewed and who merged each. Google's editors have no such setting; it sits beside File › Settings,
 * where they keep what belongs to one document, and follows that dialog's measures (docs/ui/editor.md).
 *
 * Whoever manages the document turns it on or off; everyone else sees it as it is. A submitted worktree is reviewed by
 * those who may review or merge it; to others its review is disabled with the reason. Where it cannot be turned on,
 * because the organization does not offer worktrees, the file is a PDF, or the server has no Worktree service, the
 * switch is shown disabled with that reason, in the reader's language; the server says the same in English to programs.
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
      setWorktrees(await callCapability<DocumentWorktree[]>(ids.list, { id: file.id }));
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

  const who = (party: WorktreeParty) => party.app ? t("office.review.through", { name: party.name, app: party.app.name })
    : party.agent ? t("office.review.through", { name: party.name, app: party.agent.name }) : party.name;
  const step = (done: WorktreeStep | undefined) => done ? t("office.review.step", { who: who(done.by), when: formatWhen(done.at, locale) }) : t("office.review.none");
  // Turning it off is always possible for whoever manages the document; turning it on needs somewhere to keep the changes.
  const locked = !setting?.canChange || (Boolean(setting.limit) && !setting.enabled);
  const reason = setting?.limit && !setting.enabled ? t(limits[setting.limit.code]) : setting && !setting.canChange ? t("office.review.ownerOnly") : "";

  if (reviewing) {
    return <MergeReview file={file} worktree={reviewing} who={who(reviewing.written.by)} onClose={onClose}
      onBack={() => setReviewing(undefined)} onDone={() => { setReviewing(undefined); void load().catch((cause) => setError(messageOf(cause))); }}/>;
  }
  return <Dialog className="office-settings office-review" title={t("office.review.title")} onClose={onClose}>
    {!setting && !error && <p role="status">{t("office.review.loading")}</p>}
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
        {worktrees.length > 0 && <table className="office-review-list">
          <thead><tr>
            <th scope="col">{t("office.review.state")}</th><th scope="col">{t("office.review.wrote")}</th><th scope="col">{t("office.review.reviewed")}</th>
            <th scope="col">{t("office.review.merged")}</th><th scope="col">{t("office.review.actions")}</th>
          </tr></thead>
          <tbody>{worktrees.map((worktree) => <tr key={worktree.id}>
            <td>{t(states[worktree.state])}</td>
            <td>{step(worktree.written)}</td>
            <td>{worktree.reviewed ? `${step(worktree.reviewed)} · ${t(worktree.reviewed.decision === "approved" ? "office.review.approved" : "office.review.changesRequested")}` : t("office.review.none")}</td>
            <td>{step(worktree.merged)}</td>
            <td>
              {/* What a worktree holds is read by who may edit the document or reviews it, and by its own agent; other
                  readers see that it exists and its state, and why they cannot open it (the owner, 2026-11-28). */}
              {worktree.state === "written" && worktree.canRead && <button type="button" disabled={busy}
                onClick={() => { location.hash = `#/file/${file.id}/worktree/${encodeURIComponent(worktree.id)}`; location.reload(); }}>{t("office.review.join")}</button>}
              {worktree.state === "written" && !worktree.canRead && <>
                <button type="button" disabled title={t("office.review.openHidden")} aria-describedby={`${id}-closed-${worktree.id}`}>{t("office.review.join")}</button>
                <span className="office-settings-limit" id={`${id}-closed-${worktree.id}`}>{t("office.review.openHidden")}</span>
              </>}
              {worktree.canSubmit && <button type="button" disabled={busy} onClick={() => { void act(ids.submit, worktree.id); }}>{t("office.review.submit")}</button>}
              {/* A submitted worktree is merged, or given back, from its review, where the result is shown first (AGP-052).
                  The result holds changes nobody merged yet, so it is shown only to those who may review or merge it;
                  everyone else sees the worktree's state and why they cannot look (the owner, 2026-11-28). */}
              {worktree.state === "submitted" && worktree.canPreview && <button type="button" className={worktree.canMerge ? "primary" : undefined} disabled={busy}
                onClick={() => setReviewing(worktree)}>{t("office.review.review")}</button>}
              {worktree.state === "submitted" && !worktree.canPreview && <>
                <button type="button" disabled title={t("office.review.reviewHidden")} aria-describedby={`${id}-hidden-${worktree.id}`}>{t("office.review.review")}</button>
                <span className="office-settings-limit" id={`${id}-hidden-${worktree.id}`}>{t("office.review.reviewHidden")}</span>
              </>}
              {worktree.canDiscard && <button type="button" disabled={busy} onClick={() => { void act(ids.discard, worktree.id); }}>{t("office.review.discard")}</button>}
            </td>
          </tr>)}</tbody>
        </table>}
      </section>}
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="dialog-actions"><button type="button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Dialog>;
}
