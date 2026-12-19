import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useCallback, useEffect, useRef, useState } from "react";
import { fileSpaceOperations, type FileSpace as Space, type FileSpaceFreed } from "@open-workspace/core/file-parts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { formatSize } from "@open-workspace/client-core/FileDetails";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";

/**
 * How much storage a file takes, in its details, and its owner's and managers' way to free what only older versions of
 * it use (OD2, step 4). The server reads the content to say it, so it is asked when the details open and never for a list.
 */
export default function FileSpace({ id, onFreed }: { id: string; onFreed: () => void }) {
  const t = useT();
  const [space, setSpace] = useState<Space>();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  const read = useCallback(async () => {
    try {
      const answer = await callCapability<Space>(fileSpaceOperations.get, { id });
      if (open.current) setSpace(answer);
    } catch (reason) {
      if (open.current) setError(errorText(reason));
    }
  }, [id]);
  useEffect(() => { void read(); }, [read]);

  async function free() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const done = await callCapability<FileSpaceFreed>(fileSpaceOperations.free, { id });
      if (!open.current) return;
      setStatus(done.bytes ? t("drive.space.freed", { size: formatSize(done.bytes) }) : t("drive.space.nothing"));
      if (done.bytes) onFreed();
      await read();
    } catch (reason) {
      if (open.current) setError(errorText(reason));
    } finally {
      if (open.current) { setBusy(false); setAsking(false); }
    }
  }

  const unused = space?.unused.bytes ?? 0;
  return <section className="dr-labels-panel" aria-labelledby="dr-space-title">
    <h3 id="dr-space-title">{t("drive.space.title")}</h3>
    {error && <p className="dr-labels-error" role="alert">{error}</p>}
    {!space && !error && <LoadingBar label={t("drive.space.loading")}/>}
    {space && <p className="dr-space-used">{unused
      ? t("drive.space.usedWithUnused", { size: formatSize(space.bytes), unused: formatSize(unused) })
      : t("drive.space.used", { size: formatSize(space.bytes) })}</p>}
    {space && !space.judged && <p className="dr-labels-empty">{t("drive.space.notJudged")}</p>}
    {Boolean(space?.waiting.bytes) && <p className="dr-labels-empty">{t("drive.space.waiting", { size: formatSize(space!.waiting.bytes) })}</p>}
    {status && <p className="dr-labels-status" role="status">{status}</p>}
    {unused > 0 && <div><button type="button" className="secondary" disabled={busy} onClick={() => { setStatus(""); setAsking(true); }}>{t("drive.space.free")}</button></div>}
    {asking && <Modal labelledBy="dr-space-confirm" onClose={() => { if (!busy) setAsking(false); }}>
      <h2 id="dr-space-confirm">{t("drive.space.confirmTitle", { size: formatSize(unused) })}</h2>
      <p>{t("drive.space.confirmCurrent")}</p>
      <p>{t("drive.space.confirmVersions")}</p>
      <p><strong>{t("drive.space.confirmForGood")}</strong></p>
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(false)}>{t("workspace.cancel")}</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void free()}>{t(busy ? "drive.space.freeing" : "drive.space.free")}</button>
      </div>
    </Modal>}
  </section>;
}
