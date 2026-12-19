import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useCallback, useEffect, useState } from "react";
import type { Subject } from "@open-workspace/core/access";
import type { Part } from "@open-workspace/core/parts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { AskForPart } from "@open-workspace/client-core/PartsRefused";
import { readCard } from "@open-workspace/client-core/people/directory";
import { can } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PartPeople, type NamedSubject } from "./parts-people";
import "./settings.css";

/*
 * File › Protected parts (PP1; decision 0095): every protected part of the document, whatever the editor, through the
 * capabilities programs use (office.part.*). Whoever protected a part, and who manages the file, chooses whom it names
 * and removes the protection; who does not pass a part sees whose it is and asks for access to it. Making a protection is the editor's own, where
 * the range, paragraph, slide or object is selected.
 */

interface PartView extends Pick<Part, "id" | "kind" | "name" | "line" | "createdBy" | "version"> {
  where?: { sheet?: string; ranges?: string[]; object?: string };
  you: { view: boolean; edit: boolean; manage: boolean; passes: boolean };
  people?: NamedSubject[];
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Who protected a part, without the card other lists open on a name: it would be cut off at the dialog's edge. */
function Maker({ id }: { id: string }) {
  const t = useT();
  const [name, setName] = useState<string>();
  useEffect(() => {
    let live = true;
    void readCard(id).then((card) => { if (live) setName(card?.name ?? t("workspace.people.unknown")); });
    return () => { live = false; };
  }, [id, t]);
  return name === undefined ? <>…</> : <PersonChip id={id} name={name} size={20}/>;
}

export function ProtectedPartsDialog({ file, flush, onClose }: EditorDialogProps) {
  const t = useT();
  const [parts, setParts] = useState<PartView[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const { parts: found } = await callCapability<{ parts: PartView[] }>("office.part.list", { file: file.id });
    setParts(found);
  }, [file.id]);
  // What was protected a moment ago is on the server first.
  useEffect(() => { void flush().catch(() => undefined).then(load).catch((cause) => setError(messageOf(cause))); }, [flush, load]);

  async function change(make: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await make(); await load(); } catch (cause) { setError(messageOf(cause)); } finally { setBusy(false); }
  }
  const people = (part: PartView) => {
    if (!part.people) return null;
    if (part.line.edit === "all") return <p className="parts-hint">{t("office.parts.reach.all")}</p>;
    return <PartPeople named={part.people} maker={part.createdBy} disabled={busy}
      onAdd={part.you.manage ? ({ subject }) => void change(() => callCapability("office.part.grant", { file: file.id, part: part.id, subject })) : undefined}
      onRemove={part.you.manage ? ({ subject }: { subject: Subject }) => void change(() => callCapability("office.part.revoke", { file: file.id, part: part.id, subject })) : undefined}/>;
  };

  return <Dialog title={t("office.parts.title")} className="office-settings office-parts" onClose={onClose}>
    <p className="office-settings-help">{t("office.parts.hint")}</p>
    {error && <p role="alert">{error}</p>}
    {!parts && !error && <LoadingBar label={t("office.parts.loading")}/>}
    {parts && !parts.length && <p>{t("office.parts.none")}</p>}
    {parts && parts.length > 0 && <ul className="parts-list" aria-label={t("office.parts.title")}>{parts.map((part) => {
      const name = part.name || t("workspace.parts.unnamed");
      return <li key={part.id} aria-label={name}>
        <div className="parts-name">{name}
          <span className="parts-hint">{[t(`office.parts.kind.${part.kind}`), part.where?.sheet, part.where?.ranges?.join(", ")].filter(Boolean).join(" · ")}</span>
          <span className="parts-hint">{t("office.parts.by")} <Maker id={part.createdBy}/></span>
        </div>
        {part.you.edit ? <span className="part-mark open">{t("office.parts.youEdit")}</span> : <span className="part-mark">{t("office.parts.youDoNot")}</span>}
        {!part.you.passes && can(file, "canEdit") && <AskForPart file={file.id} part={part} ask={(input) => callCapability("office.part.request", input)}/>}
        {part.you.manage && <button type="button" className="text-button" disabled={busy} aria-label={t("office.parts.removeNamed", { name })} onClick={() => void change(() => callCapability("office.part.unprotect", { file: file.id, part: part.id }))}>{t("office.parts.remove")}</button>}
        {people(part)}
      </li>;
    })}</ul>}
    <div className="dialog-actions"><button type="button" onClick={onClose}>{t("workspace.close")}</button></div>
  </Dialog>;
}
