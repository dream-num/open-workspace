import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { pendingChangeCapabilities } from "@open-workspace/core/pending-changes";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Check, Pencil, Send, Trash2 } from "@open-workspace/client-core/ui/icons";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { draftFormulaView } from "../compare";
import { CompareFrame, SnapshotComparison } from "./Compare";
import type { ComparisonInput } from "./engine";
import { historyFor } from "./history";

interface Review {
  pendingId?: string;
  busy: boolean;
  ready: boolean;
  excluded: number;
  error: string;
  note: string;
  setNote(note: string): void;
  confirm?(): void;
  request?(): void;
  discard?(): void;
}

function ReviewActions({ review }: { review: Review }) {
  const t = useT();
  const [mode, setMode] = useState<"review" | "feedback" | "reject">("review");
  const { pendingId, busy, ready, note, excluded, confirm, request, discard } = review;
  useEffect(() => {
    if (pendingId) void callCapability(pendingChangeCapabilities.markOpened, { id: pendingId, comparisonOpened: true }).catch(() => undefined);
  }, [pendingId]);
  if (!confirm && !request && !discard) return null;
  return <div className="oc-review" onKeyDown={event => {
    if (event.key !== "Escape" || mode === "review") return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) setMode("review");
  }}>
    {review.error && <span role="alert" className="error">{review.error}</span>}
    {mode === "review" ? <>
      {excluded > 0 && <span className="oc-excluded">{t("office.review.excluded", { count: excluded })}</span>}
      {discard && <Button variant="text" className="oc-reject" disabled={busy} onClick={() => setMode("reject")}>{t("office.review.reject")}</Button>}
      {request && <Button variant="outlined" icon={Pencil} disabled={busy} onClick={() => setMode("feedback")}>{t("office.review.requestChanges")}</Button>}
      {confirm && <Button variant="filled" icon={Check} disabled={busy || !ready} onClick={confirm}>{t("office.review.confirmMerge")}</Button>}
    </> : <>
      {mode === "feedback"
        ? <input autoFocus type="text" maxLength={2000} disabled={busy} value={note} onChange={event => review.setNote(event.target.value)}
            aria-label={t("office.review.feedback")} placeholder={t("office.review.revisionNotePlaceholder")}/>
        : <span role="status">{t("office.review.rejectPrompt")}</span>}
      <Button variant="text" autoFocus={mode === "reject"} disabled={busy} onClick={() => setMode("review")}>{t("workspace.cancel")}</Button>
      {mode === "feedback"
        ? <Button variant="filled" icon={Send} disabled={busy || !note.trim()} onClick={request}>{t("office.review.sendFeedback")}</Button>
        : <Button variant="danger" icon={Trash2} disabled={busy} onClick={discard}>{t("office.review.discard")}</Button>}
    </>}
  </div>;
}

export default function CompareDraft({ file, snapshots, revision, worktree, review, onClose }: {
  review: Review;
  revision?: number; worktree?: string;
  file: WorkspaceFile; snapshots: { theirs?: unknown; mine?: unknown }; onClose(): void;
}) {
  const t = useT();
  const [input, setInput] = useState<ComparisonInput>();
  useEffect(() => {
    const controller = new AbortController();
    const left = file.kind === "sheet" ? draftFormulaView(snapshots.theirs) : undefined;
    const right = file.kind === "sheet" ? draftFormulaView(snapshots.mine) : undefined;
    const source = {
      fileId: file.id, name: file.name, kind: file.kind,
      formulaPreview: !!(left || right),
      left: { revision, unitData: left ?? snapshots.theirs }, right: { unitData: right ?? snapshots.mine },
    };
    if (!worktree) setInput(source);
    else void historyFor(source, controller.signal, worktree).then(history => {
      if (!controller.signal.aborted) setInput({ ...source, history });
    });
    return () => controller.abort();
  }, [file, snapshots, revision, worktree]);
  return <CompareFrame onClose={onClose}>
    {input ? <SnapshotComparison input={input} left={t("office.review.reviewNow")} right={t("office.review.reviewAfter")}>
      <ReviewActions review={review}/>
    </SnapshotComparison>
      : <LoadingBar label={t("office.comparison.loading")}/>}
  </CompareFrame>;
}
