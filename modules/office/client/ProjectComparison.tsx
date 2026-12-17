import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { DraftDifference } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { compareRevisions, comparisonPreviewSize, type RevisionPair } from "./compare-revisions";
import type { HistoricalSnapshotPayload } from "./historical-snapshot";
import "./settings.css";
import "./project-comparison.css";

interface Pair extends RevisionPair {
  leftSnapshot?: Pick<HistoricalSnapshotPayload, "fileId" | "kind" | "nativeRevision" | "snapshot">;
}

export default function ProjectComparison({ onClose, ...pair }: Pair & { onClose(): void }) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  // Changing the pair must clear the previous file's text before the next request starts.
  const key = JSON.stringify([pair.fileId, pair.kind, pair.left, pair.right, attempt]);
  return <Dialog title={t("office.comparison.title")} className="office-comparison" onClose={onClose}>
    <Comparison key={key} {...pair} retry={() => setAttempt(value => value + 1)}/>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button>
    </div>
  </Dialog>;
}

function Comparison({ fileId, kind, left, right, leftSnapshot, retry }: Pair & { retry(): void }) {
  const t = useT();
  const [changes, setChanges] = useState<DraftDifference[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = (nativeRevision: number) => callCapability<HistoricalSnapshotPayload>(
      "office.version.snapshot", { id: fileId, nativeRevision }, { signal },
    );
    void Promise.all([leftSnapshot ?? read(left), read(right)]).then(([before, after]) => {
      if (!signal.aborted) setChanges(compareRevisions({ fileId, kind, left, right }, before, after) ?? null);
    }).catch(() => {
      if (!signal.aborted) setChanges(null);
    });
    return () => controller.abort();
  }, [fileId, kind, left, right, leftSnapshot]);

  if (changes === undefined) return <p className="office-review-status" role="status">{t("office.comparison.loading")}</p>;
  if (changes === null) return <div className="office-review-actions">
    <p className="error" role="alert">{t("office.comparison.unavailable")}</p>
    <button type="button" className="text-button" onClick={retry}>{t("workspace.tryAgain")}</button>
  </div>;
  return <>
    <p className="office-settings-help">
      {t(kind === "sheet" ? "office.comparison.cells" : "office.comparison.paragraphs")}
    </p>
    <div className="office-review-table-wrap">
      <table className="office-review-list" aria-label={t("office.comparison.title")}>
        <thead><tr>
          <th scope="col">{t("office.review.reviewPlace")}</th>
          <th scope="col">{t("office.comparison.reference", { revision: String(left) })}</th>
          <th scope="col">{t("office.comparison.latest", { revision: String(right) })}</th>
        </tr></thead>
        <tbody>
          {changes.length === 0 && <tr><td colSpan={3}>{t("office.comparison.noChanges")}</td></tr>}
          {changes.slice(0, comparisonPreviewSize).map(({ place, theirs, mine }) => <tr key={place}>
            <th scope="row"><UserText>{place}</UserText></th>
            <td>{theirs ? <UserText>{theirs}</UserText> : t("office.review.none")}</td>
            <td>{mine ? <UserText>{mine}</UserText> : t("office.review.none")}</td>
          </tr>)}
        </tbody>
        {changes.length > comparisonPreviewSize && <tfoot><tr>
          <td colSpan={3}>{t("office.comparison.limited", { count: comparisonPreviewSize })}</td>
        </tr></tfoot>}
      </table>
    </div>
  </>;
}
