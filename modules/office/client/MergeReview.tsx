import { useEffect, useId, useRef, useState } from "react";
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
import { readContent } from "@open-workspace/client-core/storage";
import { buildSelectiveSnapshot, comparisonOf } from "./compare";
import type { OfficeKind } from "./kinds";
import type { MergeShown } from "./merge-preview";
import type { EditorSession } from "./session";
import "./settings.css";

/*
 * A reviewer's look at an agent's worktree before merging it (BP60 Part N / AP5, AGP-052): the document as merging
 * would leave it, in a read-only editor, beside server-computed facts, provenance, cell/paragraph diffs, an optional
 * revision note input for "Ask for changes", and Confirm/Merge.
 */

const SHOWN = 50;
type Phase =
  | { at: "loading" }
  | { at: "shown"; behind: boolean; differences?: DraftDifference[] }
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
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [rejectedPlaces, setRejectedPlaces] = useState<string[]>([]);
  const snapshotsRef = useRef<{ theirs?: unknown; mine?: unknown }>({});
  // Asked again after the document moved under the reviewer, so that they look at what they would merge.
  const [round, setRound] = useState(0);
  const user = session?.principal?.user;

  useEffect(() => {
    if (!pendingChange) return;
    void callCapability(pcIds.markOpened, { id: pendingChange.id, comparisonOpened: true }).catch(() => undefined);
  }, [pendingChange?.id]);

  useEffect(() => {
    if (!user || !editor) return;
    let alive = true;
    let shown: EditorSession | undefined;
    const container = editor;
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
      const beforeSnapshot = compare ? await readContent(file.id) : undefined;
      const afterSnapshot = compare ? shown.save() : undefined;
      snapshotsRef.current = { theirs: beforeSnapshot, mine: afterSnapshot };
      setRejectedPlaces([]);
      const differences = compare ? compare(beforeSnapshot, afterSnapshot, SHOWN + 1) : undefined;
      if (alive) setPhase({ at: "shown", behind: result.behind, ...(differences ? { differences } : {}) });
    })().catch((cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive = false; shown?.dispose(); container.replaceChildren(); };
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
    if (pendingChange && trimmed) {
      await callCapability(pcIds.requestChanges, { id: pendingChange.id, note: trimmed });
      return;
    }
    await callCapability(ids.review, { id: file.id, worktree: worktree.id, decision: "changes_requested", ...(trimmed ? { note: trimmed } : {}) });
  });
  const rejectedSet = new Set(rejectedPlaces);
  const togglePlace = (place: string) => {
    setRejectedPlaces((prev) => prev.includes(place) ? prev.filter((item) => item !== place) : [...prev, place]);
  };
  const confirmMerge = () => answer(async () => {
    if (pendingChange) {
      const editedSnapshot = rejectedSet.size > 0
        ? buildSelectiveSnapshot(file.kind as OfficeKind, snapshotsRef.current.theirs, snapshotsRef.current.mine, rejectedSet)
        : undefined;
      const res = await callCapability<{ status: "confirmed" | "conflict"; conflictMessage?: string }>(pcIds.confirm, {
        id: pendingChange.id,
        fromCard: false,
        ...(revision !== undefined ? { expectedRevision: revision } : {}),
        ...(editedSnapshot ? { editedSnapshot } : {}),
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
  const ready = phase.at === "shown" && revision !== undefined && !allRejected;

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
        {phase.at === "loading" && !error && <p className="office-review-status" role="status">{t("office.review.reviewLoading")}</p>}
        {phase.at === "shown" && <p className="office-review-status" role="status">{t(phase.behind ? "office.review.reviewBehind" : "office.review.reviewFits")}</p>}
        {phase.at === "conflict" && <p className="office-review-status office-review-status-warn" role="status">{t("office.review.reviewConflict")}{phase.message ? ` (${phase.message})` : ""}</p>}
        {phase.at === "merged" && <p className="office-review-status" role="status">{t("office.review.reviewMerged")}</p>}
        <h3 id={`${id}-changes`}>{t("office.review.reviewChanges")}</h3>
        {phase.at === "shown" && !phase.differences && <p className="office-settings-help">{t("office.review.reviewUncompared")}</p>}
        {phase.at === "shown" && phase.differences?.length === 0 && <p className="office-settings-help">{t("office.review.reviewSame")}</p>}
        {phase.at === "shown" && Boolean(phase.differences?.length) && <div className="office-review-table-wrap"><table className="office-review-list" aria-labelledby={`${id}-changes`}>
          <thead><tr>
            <th scope="col">{t("office.review.reviewPlace")}</th>
            <th scope="col">{t("office.review.reviewNow")}</th>
            <th scope="col">{t("office.review.reviewAfter")}</th>
            {pendingChange && worktree.canMerge && <th scope="col">{t("office.review.reviewDecision")}</th>}
          </tr></thead>
          <tbody>{phase.differences!.slice(0, SHOWN).map((difference) => {
            const rejected = rejectedSet.has(difference.place);
            return <tr key={difference.place} data-change-decision={rejected ? "reject" : "accept"}>
              <th scope="row">{difference.place}</th>
              <td>{difference.theirs || t("office.review.none")}</td>
              <td className={rejected ? "office-review-rejected" : undefined}>{difference.mine || t("office.review.none")}</td>
              {pendingChange && worktree.canMerge && <td>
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
          {phase.differences!.length > SHOWN && <tfoot><tr><td colSpan={pendingChange && worktree.canMerge ? 4 : 3}>{t("office.review.reviewMore")}</td></tr></tfoot>}
        </table></div>}
        {worktree.canMerge && <label className="office-settings-field">
          <span className="office-settings-help">{t("office.review.revisionNote")}</span>
          <input type="text" value={note} onChange={(event) => setNote(event.target.value)} placeholder={t("office.review.revisionNotePlaceholder")} disabled={busy}/>
        </label>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onBack}>{t("office.review.reviewBack")}</button>
      {worktree.canDiscard && <button type="button" className="text-button" disabled={busy} onClick={() => { void discardWorktree(); }}>{t("office.review.discard")}</button>}
      {worktree.canMerge && <button type="button" className="text-button" disabled={busy} onClick={() => { void requestChanges(); }}>{t("office.review.requestChanges")}</button>}
      {worktree.canMerge && <button type="button" className="primary" disabled={busy || !ready} onClick={() => { void confirmMerge(); }}>{t("office.review.merge")}</button>}
    </div>
  </Dialog>;
}
