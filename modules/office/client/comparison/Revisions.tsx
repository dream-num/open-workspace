import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { comparisonInput, type Revision, type RevisionPair } from "../compare-revisions";
import { fileRevisions } from "../file-revisions";
import type { OfficeKind } from "../kinds";
import type { HistoricalSnapshotPayload } from "../historical-snapshot";
import { CompareFrame, SnapshotComparison } from "./Compare";
import type { ComparisonInput } from "./engine";
import { historyFor } from "./history";

interface Pair extends RevisionPair {
  leftSnapshot?: Revision;
  fixedLabels?: { left: string; right: string };
  onClose(): void;
}

export default function Revisions(props: Pair) {
  return <RevisionPicker key={JSON.stringify([props.fileId, props.kind, props.left, props.right])} {...props}/>;
}

function RevisionPicker(props: Pair) {
  const t = useT();
  const { fileId, kind, left, right, onClose, fixedLabels } = props;
  const [target, setTarget] = useState(right);
  const [versions, setVersions] = useState<number[]>([]);
  useEffect(() => {
    if (fixedLabels) return;
    const controller = new AbortController();
    void fileRevisions(kind as OfficeKind).history(fileId, controller.signal).then(ids => {
      if (!controller.signal.aborted) setVersions(ids.filter(id => id !== left && id < right));
    }).catch(() => { /* Versions are optional when the two snapshots are available. */ });
    return () => controller.abort();
  }, [fileId, kind, left, right, fixedLabels]);
  const label = (id: number) => t(id === right ? "office.comparison.latest" : "office.comparison.revision", { revision: String(id) });
  return <CompareFrame onClose={onClose} controls={!fixedLabels && versions.length > 0 &&
    <SelectControl aria-label={t("office.comparison.target")} value={target} onChange={event => setTarget(Number(event.target.value))}>
      {[right, ...versions].map(id => <option key={id} value={id}>{label(id)}</option>)}
    </SelectControl>}>
    <ReadPair key={target} {...props} right={target} label={label(target)}/>
  </CompareFrame>;
}

function ReadPair({ fileId, kind, left, right, leftSnapshot, fixedLabels, label }: Pair & { label: string }) {
  const t = useT();
  const [attempt, retry] = useState(0);
  const [input, setInput] = useState<ComparisonInput | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setInput(undefined);
    const read = (nativeRevision: number) => callCapability<HistoricalSnapshotPayload>(
      "office.version.snapshot", { id: fileId, nativeRevision }, { signal },
    );
    void Promise.all([leftSnapshot ?? read(left), read(right)]).then(async ([before, after]) => {
      if (signal.aborted) return;
      const pair = comparisonInput({ fileId, kind, left, right }, before, after);
      if (!pair) return setInput(null);
      const source = { ...pair, name: after.name };
      const history = await historyFor(source, signal);
      if (!signal.aborted) setInput({ ...source, history });
    }).catch(() => { if (!signal.aborted) setInput(null); });
    return () => controller.abort();
  }, [fileId, kind, left, right, leftSnapshot, attempt]);

  if (input === undefined) return <LoadingBar label={t("office.comparison.loading")}/>;
  if (!input) return <div className="oc-status">
    <p role="alert">{t("office.comparison.unavailable")}</p>
    <button type="button" className="text-button" onClick={() => retry(n => n + 1)}>{t("workspace.tryAgain")}</button>
  </div>;
  return <SnapshotComparison input={input} left={fixedLabels?.left ?? t("office.comparison.reference", { revision: String(left) })}
    right={fixedLabels?.right ?? label}/>;
}
