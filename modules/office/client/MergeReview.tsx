import { lazy, Suspense, useEffect, useId, useMemo, useState } from "react";
import { officeReviewCapabilities as ids, type DocumentWorktree, type WorktreePreview } from "@open-workspace/core/office-review";
import { pendingChangeCapabilities as pcIds, type PendingChangeView } from "@open-workspace/core/pending-changes";
import { useSession } from "@open-workspace/client-core/account";
import { memberPicture } from "@open-workspace/core/member-portraits";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { DraftDifference } from "@open-workspace/client-core/editor/session";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import type { HistoricalSnapshotPayload } from "./historical-snapshot";
import { buildSelectiveSnapshot, canSelectDraftChanges, comparisonOf } from "./compare";
import type { OfficeKind } from "./kinds";
import type { MergeShown } from "./merge-preview";
import type { EditorSession } from "./session";
import "./settings.css";

/*
 * A reviewer's look at an agent's worktree before merging it (BP60 Part N / AP5, AGP-052): the document as merging
 * would leave it, in a read-only editor, beside server-computed facts, provenance, cell/paragraph diffs, a
 * revision note input for "Ask for changes", and Confirm/Merge.
 */

const CompareDraft = lazy(() => import("./comparison/Draft"));
const SHOWN = 50;
type Phase =
  | { at: "loading" }
  | { at: "shown"; behind: boolean; snapshots: { theirs?: unknown; mine?: unknown }; differences?: DraftDifference[] }
  | { at: "conflict"; message: string }
  | { at: "merged" };

export function MergeReview({ file, worktree, pendingChange, who, onBack, onDone, onClose }: {
  file: WorkspaceFile; worktree: DocumentWorktree; pendingChange?: PendingChangeView; who: string;
  onBack(): void; onDone(): void; onClose(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const form = useFormFactor();
  const session = useSession();
  const id = useId();
  const [editor, setEditor] = useState<HTMLDivElement | null>(null);
  const [phase, setPhase] = useState<Phase>({ at: "loading" });
  const [revision, setRevision] = useState<number>();
  const [comparing, setComparing] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [rejectedPlaces, setRejectedPlaces] = useState<string[]>([]);
  // Asked again after the document moved under the reviewer, so that they look at what they would merge.
  const [round, setRound] = useState(0);
  const user = session?.principal?.user;

  useEffect(() => {
    if (!pendingChange || phase.at !== "shown") return;
    void callCapability(pcIds.markOpened, { id: pendingChange.id }).catch(() => undefined);
  }, [pendingChange?.id, phase.at]);

  useEffect(() => {
    if (!user || !editor) return;
    let alive = true;
    let shown: EditorSession | undefined;
    // Each evaluation owns an SDK React root. A retry must never clear another root's children.
    const container = document.createElement("div");
    container.style.cssText = "position:absolute;inset:0";
    editor.appendChild(container);
    setComparing(false);
    setPhase({ at: "loading" });
    (async () => {
      const preview = await callCapability<WorktreePreview>(ids.preview, { id: file.id, worktree: worktree.id });
      if (!alive) return;
      setRevision(preview.revision);
      if (preview.status === "merged") return setPhase({ at: "merged" });
      if (preview.status === "conflict") return setPhase({ at: "conflict", message: preview.message ?? "" });
      const { showMerge } = await import("./merge-preview");
      const result: MergeShown = await showMerge(container, file, worktree.id, {
        locale, formFactor: form, collaboration: { user: { id: user.id, name: user.name, avatar: memberPicture(user.id, user.picture, session?.defaultAvatarStyle) } },
      });
      if (result.status !== "shown") {
        if (alive) setPhase(result.status === "merged" ? { at: "merged" } : { at: "conflict", message: result.message });
        return;
      }
      shown = result.session;
      if (!alive) return shown.dispose();
      const compare = comparisonOf(file.kind as OfficeKind);
      // Compare against the revision used by the merge guard, even if the file has moved since.
      const before = await callCapability<HistoricalSnapshotPayload>("office.version.snapshot", {
        id: file.id, nativeRevision: preview.revision,
      }).catch(() => undefined);
      if (!alive) return;
      const beforeSnapshot = before?.fileId === file.id && before.kind === file.kind && before.nativeRevision === preview.revision
        ? before.snapshot : undefined;
      const afterSnapshot = beforeSnapshot && shown.save();
      const snapshots = { theirs: beforeSnapshot, mine: afterSnapshot };
      setRejectedPlaces([]);
      const differences = compare && beforeSnapshot && afterSnapshot ? compare(beforeSnapshot, afterSnapshot, SHOWN + 1) : undefined;
      if (alive) setPhase({ at: "shown", behind: result.behind, snapshots, ...(differences ? { differences } : {}) });
    })().catch((cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => {
      alive = false;
      container.remove();
      if (shown) setTimeout(() => shown?.dispose(), 0);
    };
  }, [editor, file, worktree.id, user?.id, round]);

  async function answer(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
      onDone();
    } catch (cause) {
      // The document moved since the reviewer looked: they look again before merging into it.
      if (cause instanceof CapabilityRefusal && cause.code === "conflict") {
        setError(t("office.review.reviewMoved"));
        setRound((value) => value + 1);
      } else setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  const call = (capability: string, more: object = {}) => answer(() => callCapability(capability, { id: file.id, worktree: worktree.id, ...more }));
  const discardWorktree = () =>
    pendingChange ? answer(() => callCapability(pcIds.discard, { id: pendingChange.id })) : call(ids.discard);
  const requestChanges = () => answer(async () => {
    const trimmed = note.trim();
    if (pendingChange) {
      await callCapability(pcIds.requestChanges, { id: pendingChange.id, note: trimmed });
      return;
    }
    await callCapability(ids.review, { id: file.id, worktree: worktree.id, decision: "changes_requested", ...(trimmed ? { note: trimmed } : {}) });
  });
  // A reviewer must see the very snapshot we will submit, including selective rejections.
  const rejectedSet = useMemo(() => new Set(rejectedPlaces), [rejectedPlaces]);
  const snapshots = phase.at === "shown" ? phase.snapshots : undefined;
  const selective = useMemo(() => pendingChange && worktree.canMerge && phase.at === "shown" && !phase.behind
    && canSelectDraftChanges(file.kind as OfficeKind, phase.snapshots.theirs, phase.snapshots.mine),
  [pendingChange, worktree.canMerge, phase, file.kind]);
  const proposal = useMemo(() => {
    if (!snapshots || !rejectedSet.size) return snapshots;
    const mine = buildSelectiveSnapshot(file.kind as OfficeKind, snapshots.theirs, snapshots.mine, rejectedSet);
    return { theirs: snapshots.theirs, mine };
  }, [file.kind, snapshots, rejectedSet]);
  const togglePlace = (place: string) => {
    setRejectedPlaces((prev) => prev.includes(place) ? prev.filter((item) => item !== place) : [...prev, place]);
  };
  const confirmMerge = () => answer(async () => {
    if (pendingChange) {
      const res = await callCapability<{ status: "confirmed" | "conflict"; conflictMessage?: string }>(pcIds.confirm, {
        id: pendingChange.id,
        fromCard: false,
        ...(revision !== undefined ? { expectedRevision: revision } : {}),
        ...(rejectedSet.size ? { editedSnapshot: proposal?.mine } : {}),
      });
      if (res.status === "conflict") {
        setPhase({ at: "conflict", message: res.conflictMessage ?? "" });
        throw new Error(res.conflictMessage || t("office.review.reviewConflict"));
      }
      return;
    }
    await callCapability(ids.merge, { id: file.id, worktree: worktree.id, expectedRevision: revision });
  });
  const totalShownDiffs = phase.at === "shown" ? (phase.differences?.slice(0, SHOWN).length ?? 0) : 0;
  const allRejected = totalShownDiffs > 0 && rejectedPlaces.length >= totalShownDiffs && (phase.at === "shown" && (phase.differences?.length ?? 0) <= SHOWN);
  const ready = phase.at === "shown" && revision !== undefined && !allRejected && (!rejectedSet.size || Boolean(proposal?.mine));

  return <Dialog className="office-merge" title={t("office.review.reviewTitle")} onClose={onClose}>
    <div className="office-merge-body">
      <section className="office-merge-result" aria-labelledby={`${id}-result`}>
        <h3 id={`${id}-result`}>{t("office.review.reviewResult")}</h3>
        <div className="office-merge-editor univer-host" ref={setEditor} aria-busy={phase.at === "loading"}/>
      </section>
      <section className="office-merge-side" aria-labelledby={`${id}-changes`}>
        <p className="office-settings-help">{t("office.review.reviewWritten", { who })}</p>
        {pendingChange?.provenance.suggestedByContent && <p className="office-review-badge office-review-badge-warn">{t("office.review.suggestedByContent")}</p>}
        {pendingChange && pendingChange.computedFacts.summaryLines.length > 0 && <div className="office-review-facts">
          <h3>{t("office.review.computedFacts")}</h3>
          <ul>{pendingChange.computedFacts.summaryLines.map((line) => <li key={line}>{line}</li>)}</ul>
          {pendingChange.requireDetailReasons.length > 0 && <p className="office-settings-limit">{pendingChange.requireDetailReasons.join(" · ")}</p>}
        </div>}
        {phase.at === "loading" && !error && <LoadingBar label={t("office.review.reviewLoading")}/>}
        {phase.at === "shown" && <p className="office-review-status" role="status">{t(phase.behind ? "office.review.reviewBehind" : "office.review.reviewFits")}</p>}
        {phase.at === "conflict" && <p className="office-review-status office-review-status-warn" role="status">{t("office.review.reviewConflict")}{phase.message ? ` (${phase.message})` : ""}</p>}
        {phase.at === "merged" && <p className="office-review-status" role="status">{t("office.review.reviewMerged")}</p>}
        <h3 id={`${id}-changes`}>{t("office.review.reviewChanges")}</h3>
        {phase.at === "shown" && Boolean(proposal?.theirs && proposal.mine) &&
          <button type="button" className="text-button" onClick={() => setComparing(true)}>{t("office.comparison.title")}</button>}
        {comparing && phase.at === "shown" && proposal && <Suspense fallback={<LoadingBar placement="dialog" label={t("office.comparison.loading")}/>}>
          <CompareDraft file={file} snapshots={proposal} revision={revision}
            worktree={phase.behind || rejectedSet.size ? undefined : worktree.id} onClose={() => setComparing(false)}
            review={{ pendingId: pendingChange?.id, busy, error, note, setNote, ready, excluded: rejectedSet.size,
              confirm: worktree.canMerge ? confirmMerge : undefined,
              request: worktree.canMerge ? requestChanges : undefined,
              discard: worktree.canDiscard ? discardWorktree : undefined }}/>
        </Suspense>}
        {phase.at === "shown" && !proposal?.mine && <p className="office-settings-help">{t("office.comparison.unavailable")}</p>}
        {phase.at === "shown" && phase.differences?.length === 0 && <p className="office-settings-help">{t("office.review.reviewSame")}</p>}
        {phase.at === "shown" && !!phase.differences?.length && pendingChange && worktree.canMerge && !selective &&
          <p className="office-settings-help">{t("office.review.wholeDraft")}</p>}
        {phase.at === "shown" && Boolean(phase.differences?.length) && <div className="office-review-table-wrap"><table className="office-review-list" aria-labelledby={`${id}-changes`}>
          <thead><tr>
            <th scope="col">{t("office.review.reviewPlace")}</th>
            <th scope="col">{t("office.review.reviewNow")}</th>
            <th scope="col">{t("office.review.reviewAfter")}</th>
            {selective && <th scope="col">{t("office.review.reviewDecision")}</th>}
          </tr></thead>
          <tbody>{phase.differences!.slice(0, SHOWN).map((difference) => {
            const rejected = rejectedSet.has(difference.place);
            return <tr key={difference.place} data-change-decision={rejected ? "reject" : "accept"}>
              <th scope="row">{difference.place}</th>
              <td>{difference.theirs || t("office.review.none")}</td>
              <td className={rejected ? "office-review-rejected" : undefined}>{difference.mine || t("office.review.none")}</td>
              {selective && <td>
                <button
                  type="button"
                  className={`office-review-decision${rejected ? " rejected" : " accepted"}`}
                  disabled={busy}
                  aria-pressed={!rejected}
                  aria-label={rejected ? t("office.review.acceptChangeFor", { place: difference.place }) : t("office.review.rejectChangeFor", { place: difference.place })}
                  onClick={() => togglePlace(difference.place)}
                >
                  {rejected ? t("office.review.changeRejected") : t("office.review.changeAccepted")}
                </button>
              </td>}
            </tr>;
          })}</tbody>
          {phase.differences!.length > SHOWN && <tfoot><tr><td colSpan={selective ? 4 : 3}>{t("office.review.reviewMore")}</td></tr></tfoot>}
        </table></div>}
        {worktree.canMerge && <label className="office-settings-field">
          <span className="office-settings-help">{t(pendingChange ? "office.review.feedback" : "office.review.revisionNote")}</span>
          <input type="text" maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder={t("office.review.revisionNotePlaceholder")} disabled={busy}/>
        </label>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onBack}>{t("office.review.reviewBack")}</button>
      {worktree.canDiscard && <button type="button" className="text-button" disabled={busy} onClick={() => { void discardWorktree(); }}>{t("office.review.discard")}</button>}
      {worktree.canMerge && <button type="button" className="text-button" disabled={busy || Boolean(pendingChange && !note.trim())} onClick={() => { void requestChanges(); }}>{t("office.review.requestChanges")}</button>}
      {worktree.canMerge && <button type="button" className="primary" disabled={busy || !ready} onClick={() => { void confirmMerge(); }}>{t("office.review.merge")}</button>}
    </div>
  </Dialog>;
}
