import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { FileText } from "@open-workspace/client-core/ui/icons";
import type { AgentNotice } from "@open-workspace/copilot-contracts";

export function MeetingPreview({ preview }: { preview: NonNullable<AgentNotice["preparation"]> }) {
  const t = useT();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function expand() {
    setBusy(true); setError("");
    try {
      const { event, recurrenceId, start } = preview;
      const { file } = await callCapability<{ file: string }>("copilot.meetingprep.expand", { event, recurrenceId, start });
      window.location.hash = "/file/" + encodeURIComponent(file);
    } catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); }
    finally { setBusy(false); }
  }
  return <><ul>{preview.points.map(point => <li key={point.route}><a href={"#" + point.route}><UserText>{point.text}</UserText></a></li>)}</ul>
    <div className="cp-card-actions">
      {preview.file ? <Button variant="tonal" icon={FileText} href={`#/file/${encodeURIComponent(preview.file)}`}>{t("copilot.private.openPreparation")}</Button>
        : <Button variant="filled" icon={FileText} disabled={busy} onClick={() => void expand()}>{t("copilot.private.expandPreparation")}</Button>}
    </div>
    {error && <p role="alert">{error}</p>}</>;
}
