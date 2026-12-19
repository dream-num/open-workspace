import { LoadingBar } from "../ui/LoadingBar";
import { SelectControl } from "../ui/Select";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  fileSendingOperations, type FileAccessCheck, type FileAccessEntry, type FileRecipient, type SendingRole,
} from "@open-workspace/core/file-sending";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { errorText, Modal } from "../shell";
import { UserText } from "../text";
import { CircleAlert } from "../ui/icons";
import { accessChoices, accessTitle, grantsOf, lackingOf } from "./access-logic";
import "./file-picker.css";

/*
 * The one dialog that says, before files are shown to people, who cannot open which of them (OD3, decision 0093,
 * point 5), for every app: Chat before a message goes, Mail before a mail goes, and Office when someone is mentioned in
 * a document (the owner's decision of 2026-12-11), where it is one person and one document. It offers three ways out,
 * as Google's "Share with them?" does: share, with a role no higher than the sender may give; go on without sharing
 * ("Send anyway", or for a mention "Mention without notifying"); or cancel.
 *
 * Who is asked about is the app's: people and groups Drive knows (`driveAccessCheck`), or a set of people the app
 * keeps, such as a Chat conversation, which the app checks and shares with itself (`check` and `share`). The app says
 * what its "share" and "go on" mean through `targets` and the labels. For a mention: `check` is
 * `driveAccessCheck([document], [{ kind: "user", id: person }])`, `proceedLabel` and `texts.dontShare` are "Mention
 * without notifying", and `onDone({ shared })` says whether the person is notified.
 */
export { needsAccessDialog } from "./access-logic";

/** Whom sharing from the dialog gives the role to: an app's choices, such as "the conversation" or "its members". */
export interface ShareTarget { id: string; label: string }

export interface FileAccessDialogProps {
  /** Who cannot open which file, as found already, or how to find it. */
  check: FileAccessCheck | (() => Promise<FileAccessCheck>);
  /**
   * Whom to share with, when there is a choice; the first is chosen. Left out, those who cannot open the files, through
   * Drive's grant of access.
   */
  targets?: ShareTarget[];
  /** Shares as the app does it. Left out, each file is shared through Drive with each recipient who cannot open it. */
  share?(input: { target: string; role: SendingRole; check: FileAccessCheck }): Promise<void>;
  /** The title, or how to make it from the check. By default "Share with them?", or who cannot or may not open the files where there is nothing to share. */
  title?: string | ((check: FileAccessCheck | undefined) => string);
  /**
   * The app's own words, where it has its own, for what the dialog says by default: the warning when people from outside
   * are among the recipients, the line for each file, the choice not to share, the role's label, and what is said when
   * the sender may share none of the files.
   */
  texts?: { external?: string; describe?(entry: FileAccessEntry): string; dontShare?: string; role?: string; cannotShareAny?: string; roles?: Partial<Record<SendingRole, string>> };
  /** The button that shares and goes on: "Share and send". */
  shareLabel?: string;
  /** The button that goes on without sharing: "Send anyway", "Mention without notifying". */
  proceedLabel?: string;
  /** What the app adds under the choices, such as a guest policy. */
  note?: ReactNode;
  /** Gone on: shared or not. The dialog stays open, busy, until it settles, and shows its failure. */
  onDone(result: { shared: boolean }): void | Promise<void>;
  onCancel(): void;
}

/** Drive's answer for people and groups (its access check), for an app whose recipients are those, by the names it gives. */
export async function driveAccessCheck(files: readonly string[], recipients: readonly FileRecipient[]): Promise<FileAccessCheck> {
  const check = await callCapability<FileAccessCheck>(fileSendingOperations.accessCheck, {
    files: [...new Set(files)],
    recipients: recipients.filter((each) => each.kind === "user" || each.kind === "group").map(({ kind, id }) => ({ kind, id })),
  });
  const named = new Map(recipients.map((each) => [`${each.kind}:${each.id}`, each.name]));
  return { ...check, files: check.files.map((entry) => ({ ...entry,
    cannotOpen: entry.cannotOpen.map((each) => ({ ...each, name: named.get(`${each.kind}:${each.id}`) ?? each.name })) })) };
}

/** Shares each file through Drive with each recipient who cannot open it and can be given a role from here. */
export async function shareThroughDrive(check: FileAccessCheck, role: SendingRole) {
  for (const { file, subject } of grantsOf(check)) await callCapability("drive.access.grant", { id: file, subject, role });
}

const titles = { external: "workspace.fileAccess.externalTitle", share: "workspace.fileAccess.title", cannot: "workspace.fileAccess.cannotTitle", unknown: "workspace.fileAccess.unknownTitle" } as const;

export function FileAccessDialog({ check: given, targets, share, title, texts = {}, shareLabel, proceedLabel, note, onDone, onCancel }: FileAccessDialogProps) {
  const t = useT();
  const titleId = useId();
  const [check, setCheck] = useState<FileAccessCheck | undefined>(typeof given === "function" ? undefined : given);
  const [target, setTarget] = useState<string>(targets?.[0]?.id ?? "people");
  const [role, setRole] = useState<SendingRole>("viewer");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (typeof given !== "function") { setCheck(given); return; }
    let live = true;
    void given().then((found) => { if (live) setCheck(found); }, (failure: unknown) => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [given]);

  const { lacking, roles } = accessChoices(check);
  const canShare = roles.length > 0;
  const sharing = canShare && target !== "none";
  useEffect(() => { if (roles.length && !roles.includes(role)) setRole(roles[0]); }, [roles.join()]);

  async function go(shared: boolean) {
    if (!check) return;
    setBusy(true);
    setError("");
    try {
      if (shared) await (share ? share({ target, role, check }) : shareThroughDrive(check, role));
      await onDone({ shared });
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }

  const name = (recipient: FileRecipient) => recipient.name ?? recipient.id;
  const lines = (entry: FileAccessEntry) => {
    if (texts.describe) return [texts.describe(entry)];
    const { cannot, unknown } = lackingOf(entry);
    const file = entry.file.name ?? entry.file.id;
    return [...(cannot.length ? [t("workspace.fileAccess.cannotOpen", { name: file, people: cannot.map(name).join(", ") })] : []),
      ...(unknown.length ? [t("workspace.fileAccess.unknown", { name: file, people: unknown.map(name).join(", ") })] : [])];
  };
  // Whom access cannot be given to from here. Those it is not known of are named too where sharing is offered, which leaves them out.
  const kept = (entry: FileAccessEntry) => entry.cannotOpen.filter((recipient) => recipient.shareable === false && (canShare || !recipient.unknown));
  return <Modal labelledBy={titleId} className="fp-access" onClose={onCancel}>
    <h2 id={titleId}>{typeof title === "function" ? title(check) : title ?? t(titles[accessTitle(check)])}</h2>
    {!check && !error && <LoadingBar label={t("workspace.picker.loading")}/>}
    {check?.external && <p className="fp-warning" role="alert"><CircleAlert size={18} aria-hidden/>{texts.external ?? t("workspace.fileAccess.external")}</p>}
    {lacking.length > 0 && <ul className="fp-lacking" aria-label={t("workspace.fileAccess.whoCannot")}>
      {lacking.map((entry) => <li key={entry.file.id} data-file={entry.file.id}>
        {lines(entry).map((line) => <UserText key={line}>{line}</UserText>)}
        {!entry.canShare && <small>{t("workspace.fileAccess.cannotShare")}</small>}
        {entry.canShare && kept(entry).length > 0 && <small>{t("workspace.fileAccess.notFromHere", { people: kept(entry).map(name).join(", ") })}</small>}
      </li>)}
    </ul>}
    {lacking.length > 0 && (canShare ? <fieldset className="fp-choices">
      <legend>{t("workspace.fileAccess.giveAccess")}</legend>
      {(targets ?? [{ id: "people", label: t("workspace.fileAccess.shareWithThem") }]).map((each) =>
        <label key={each.id} className="fp-radio"><input type="radio" name={`${titleId}-to`} checked={target === each.id} onChange={() => setTarget(each.id)}/><span>{each.label}</span></label>)}
      <label className="fp-radio"><input type="radio" name={`${titleId}-to`} checked={target === "none"} onChange={() => setTarget("none")}/><span>{texts.dontShare ?? t("workspace.fileAccess.dontShare")}</span></label>
      {sharing && <label className="fp-role">{texts.role ?? t("workspace.fileAccess.role")}<SelectControl value={role} onChange={(event) => setRole(event.target.value as SendingRole)}>
        {roles.map((each) => <option key={each} value={each}>{texts.roles?.[each] ?? t(`workspace.fileAccess.role.${each}`)}</option>)}
      </SelectControl></label>}
      {note}
    </fieldset> : lacking.every((entry) => !entry.canShare) && <p className="fp-note">{texts.cannotShareAny ?? t("workspace.fileAccess.cannotShareAny")}</p>)}
    {error && <p className="fp-error" role="alert">{error}</p>}
    <div className="fp-actions">
      <button type="button" className="fp-text" onClick={onCancel}>{t("workspace.cancel")}</button>
      <button type="button" className="fp-primary" disabled={!check || busy} onClick={() => void go(sharing && lacking.length > 0)}>
        {sharing && lacking.length > 0 ? shareLabel ?? t("workspace.fileAccess.shareAndSend") : proceedLabel ?? t("workspace.fileAccess.sendAnyway")}</button>
    </div>
  </Modal>;
}
