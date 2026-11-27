import { useEffect, useId, useRef, useState } from "react";
import { officeReviewCapabilities as ids, type DocumentWorktree, type WorktreePreview } from "@open-workspace/core/office-review";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { DraftDifference } from "@open-workspace/client-core/editor/session";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { readContent } from "@open-workspace/client-core/storage";
import { comparisonOf } from "./compare";
import type { OfficeKind } from "./kinds";
import type { MergeShown } from "./merge-preview";
import type { EditorSession } from "./session";
import "./settings.css";

/*
 * A reviewer's look at an agent's worktree before merging it (AP5, AGP-052): the document as merging would leave it, in
 * a read-only editor, beside what merging changes and the reviewer's three answers. It follows Google Docs' review of
 * suggested edits, where the document shows the suggestions in place and a list beside it accepts or rejects them: here
 * the SDK merges the worktree as a whole, so the answers are Merge, Ask for changes and Discard, for all of it.
 *
 * The result is the Univer SDK's (merge-preview.ts). What merging changes is the difference between the document as
 * Drive has it now and that result, cell by cell for a sheet and paragraph by paragraph for a document (compare.ts);
 * the other kinds are shown whole, and the list says that they are not compared change by change.
 */

const SHOWN = 50;
type Phase =
  | { at: "loading" }
  | { at: "shown"; behind: boolean; differences?: DraftDifference[] }
  | { at: "conflict"; message: string }
  | { at: "merged" };

export function MergeReview({ file, worktree, who, onBack, onDone, onClose }: {
  file: WorkspaceFile; worktree: DocumentWorktree; who: string;
  onBack(): void; onDone(): void; onClose(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const form = useFormFactor();
  const session = useSession();
  const id = useId();
  const editor = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>({ at: "loading" });
  const [revision, setRevision] = useState<number>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Asked again after the document moved under the reviewer, so that they look at what they would merge.
  const [round, setRound] = useState(0);
  const user = session?.principal?.user;

  useEffect(() => {
    if (!user || !editor.current) return;
    let alive = true;
    let shown: EditorSession | undefined;
    const container = editor.current;
    setPhase({ at: "loading" });
    (async () => {
      const preview = await callCapability<WorktreePreview>(ids.preview, { id: file.id, worktree: worktree.id });
      if (!alive) return;
      setRevision(preview.revision);
      if (preview.status === "merged") return setPhase({ at: "merged" });
      if (preview.status === "conflict") return setPhase({ at: "conflict", message: preview.message ?? "" });
      const { showMerge } = await import("./merge-preview");
      const result: MergeShown = await showMerge(container, file, worktree.id, {
        locale, formFactor: form, collaboration: { user: { id: user.id, name: user.name, ...(user.picture ? { avatar: user.picture } : {}) } },
      });
      if (result.status !== "shown") {
        if (alive) setPhase(result.status === "merged" ? { at: "merged" } : { at: "conflict", message: result.message });
        return;
      }
      shown = result.session;
      if (!alive) return shown.dispose();
      const compare = comparisonOf(file.kind as OfficeKind);
      const differences = compare ? compare(await readContent(file.id), shown.save(), SHOWN + 1) : undefined;
      if (alive) setPhase({ at: "shown", behind: result.behind, ...(differences ? { differences } : {}) });
    })().catch((cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive = false; shown?.dispose(); container.replaceChildren(); };
  }, [file, worktree.id, user?.id, round]);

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
  const ready = phase.at === "shown" && revision !== undefined;

  return <Dialog className="office-merge" title={t("office.review.reviewTitle")} onClose={onClose}>
    <div className="office-merge-body">
      <section className="office-merge-result" aria-labelledby={`${id}-result`}>
        <h3 id={`${id}-result`}>{t("office.review.reviewResult")}</h3>
        <div className="office-merge-editor univer-host" ref={editor} aria-busy={phase.at === "loading"}/>
      </section>
      <section className="office-merge-side" aria-labelledby={`${id}-changes`}>
        <p className="office-settings-help">{t("office.review.reviewWritten", { who })}</p>
        {phase.at === "loading" && !error && <p role="status">{t("office.review.reviewLoading")}</p>}
        {phase.at === "shown" && <p role="status">{t(phase.behind ? "office.review.reviewBehind" : "office.review.reviewFits")}</p>}
        {phase.at === "conflict" && <p role="status">{t("office.review.reviewConflict")}{phase.message ? ` (${phase.message})` : ""}</p>}
        {phase.at === "merged" && <p role="status">{t("office.review.reviewMerged")}</p>}
        <h3 id={`${id}-changes`}>{t("office.review.reviewChanges")}</h3>
        {phase.at === "shown" && !phase.differences && <p className="office-settings-help">{t("office.review.reviewUncompared")}</p>}
        {phase.at === "shown" && phase.differences?.length === 0 && <p className="office-settings-help">{t("office.review.reviewSame")}</p>}
        {phase.at === "shown" && Boolean(phase.differences?.length) && <table className="office-review-list" aria-labelledby={`${id}-changes`}>
          <thead><tr><th scope="col">{t("office.review.reviewPlace")}</th><th scope="col">{t("office.review.reviewNow")}</th><th scope="col">{t("office.review.reviewAfter")}</th></tr></thead>
          <tbody>{phase.differences!.slice(0, SHOWN).map((difference) => <tr key={difference.place}>
            <th scope="row">{difference.place}</th><td>{difference.theirs || t("office.review.none")}</td><td>{difference.mine || t("office.review.none")}</td>
          </tr>)}</tbody>
          {phase.differences!.length > SHOWN && <tfoot><tr><td colSpan={3}>{t("office.review.reviewMore")}</td></tr></tfoot>}
        </table>}
        {error && <p role="alert">{error}</p>}
      </section>
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onBack}>{t("office.review.reviewBack")}</button>
      {worktree.canDiscard && <button type="button" className="text-button" disabled={busy} onClick={() => { void call(ids.discard); }}>{t("office.review.discard")}</button>}
      {worktree.canMerge && <button type="button" className="text-button" disabled={busy} onClick={() => { void call(ids.review, { decision: "changes_requested" }); }}>{t("office.review.requestChanges")}</button>}
      {worktree.canMerge && <button type="button" className="primary" disabled={busy || !ready} onClick={() => { void call(ids.merge, { expectedRevision: revision }); }}>{t("office.review.merge")}</button>}
    </div>
  </Dialog>;
}
