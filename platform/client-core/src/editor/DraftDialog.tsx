import { useEffect, useId, useState } from "react";
import type { DraftReason } from "@open-workspace/core/files";
import { LoadingBar } from "../ui/LoadingBar";
import { useT } from "../i18n";
import { Modal } from "../shell";
import type { DraftDifference } from "./session";

/*
 * A draft kept on a conflict (EN1; ENT-001, ENT-002), as the person meets it in the editor: why their changes could not
 * be saved, where they are kept, and the choices Google's editors leave to someone whose work met another's: compare,
 * keep theirs, keep mine as a copy, and take it out as a file when the file's settings let them download it.
 */

/** Where the person's changes are: kept by the server, held by this tab until the server takes them, or nowhere. */
export type DraftPlace = "kept" | "pending" | "protected" | "local";

/** How many differences the comparison lists before saying there are more. */
const SHOWN = 50;

export interface DraftDialogProps {
  reason: DraftReason;
  place: DraftPlace;
  /** Reads the file as it is now and the draft, both as the editor saves them. */
  contents(): Promise<{ theirs: unknown; mine: unknown }>;
  /** The editor's comparison; absent when it has none. */
  compare?: (theirs: unknown, mine: unknown, limit: number) => DraftDifference[];
  /** Absent with a reason when the file's settings do not let the person download it. */
  canDownload: boolean;
  onKeepTheirs(): unknown;
  onKeepMine(): unknown;
  onDownload(): unknown;
  /** Leaves the draft as it is and closes the dialog; the editor offers it again. Absent where nothing is kept. */
  onLater?(): void;
  run(action: () => unknown): void;
}

export function DraftDialog(props: DraftDialogProps) {
  const t = useT();
  const title = useId();
  const { place, reason } = props;
  const [compared, setCompared] = useState<{ differences?: DraftDifference[]; same?: boolean } | "loading">();
  const [error, setError] = useState("");
  const close = () => props.onLater?.();
  useEffect(() => { setCompared(undefined); }, [place]);

  async function compare() {
    setError("");
    setCompared("loading");
    try {
      const { theirs, mine } = await props.contents();
      if (props.compare) {
        const differences = props.compare(theirs, mine, SHOWN + 1);
        setCompared({ differences, same: differences.length === 0 });
      } else setCompared({ same: JSON.stringify(theirs) === JSON.stringify(mine) });
    } catch (failure) {
      setCompared(undefined);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  const text = place === "protected" ? "workspace.draft.protectedText" : place === "local" ? "workspace.draft.localText"
    : place === "pending" ? "workspace.draft.pendingText" : reason === "failed" ? "workspace.draft.failedText" : "workspace.draft.conflictText";
  const kept = place === "kept";
  return <Modal className="draft-dialog" labelledBy={title} onClose={close}>
    <h2 id={title}>{t(kept ? "workspace.draft.keptTitle" : "workspace.draft.unsavedTitle")}</h2>
    <p>{t(text)}</p>
    {compared === "loading" && <LoadingBar label={t("workspace.draft.comparing")}/>}
    {compared && compared !== "loading" && (compared.same ? <p role="status">{t("workspace.draft.same")}</p>
      : !compared.differences ? <p role="status">{t("workspace.draft.differs")}</p>
        : <table className="draft-compare" aria-label={t("workspace.draft.compareLabel")}>
          <thead><tr><th scope="col">{t("workspace.draft.where")}</th><th scope="col">{t("workspace.draft.theirs")}</th><th scope="col">{t("workspace.draft.mine")}</th></tr></thead>
          <tbody>{compared.differences.slice(0, SHOWN).map((difference) => <tr key={difference.place}>
            <th scope="row">{difference.place}</th><td dir="auto">{difference.theirs}</td><td dir="auto">{difference.mine}</td>
          </tr>)}</tbody>
          {compared.differences.length > SHOWN && <tfoot><tr><td colSpan={3}>{t("workspace.draft.more")}</td></tr></tfoot>}
        </table>)}
    {error && <p className="draft-error" role="alert">{error}</p>}
    {!props.canDownload && place !== "protected" && <p className="draft-note">{t("workspace.draft.downloadNotAllowed")}</p>}
    <div className="dialog-actions draft-actions">
      {place !== "protected" && <button type="button" className="text-button" disabled={compared === "loading"} onClick={() => void compare()}>{t("workspace.draft.compare")}</button>}
      {place !== "protected" && <button type="button" className="text-button" disabled={!props.canDownload}
        title={props.canDownload ? undefined : t("workspace.draft.downloadNotAllowed")} onClick={() => props.run(props.onDownload)}>{t("workspace.draft.download")}</button>}
      {(kept || place === "local") && <button type="button" className="text-button" disabled={!kept}
        title={kept ? undefined : t("workspace.draft.copyNeedsServer")} onClick={() => props.run(props.onKeepMine)}>{t("workspace.draft.keepMine")}</button>}
      {kept && props.onLater && <button type="button" className="text-button" onClick={close}>{t("workspace.draft.later")}</button>}
      <button type="button" className="primary" onClick={() => props.run(props.onKeepTheirs)}>{t("workspace.draft.keepTheirs")}</button>
    </div>
  </Modal>;
}
