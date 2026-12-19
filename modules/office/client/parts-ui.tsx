import { useEffect, useState, type ComponentType } from "react";
import {
  IAuthzIoService, ICommandService, LocaleService, ObjectPermissionService, type Injector, type IObjectPermissionPolicy, type Univer,
} from "@univerjs/core";
import { UnitAction, UnitObject, UnitRole, type ICollaborator } from "@univerjs/protocol";
import { ComponentManager, openObjectPermissionDialog, type IObjectPermissionButtonProps } from "@univerjs/ui";
import type { Subject } from "@open-workspace/core/access";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PartPeople, type NamedSubject } from "./parts-people";
import type { OfficeKind } from "./kinds";

/*
 * The people of a protection, in the editors' own panels (PP1; decision 0095). The SDK's panels choose them from a list
 * of their own; here they are chosen with the workspace's one picker (PEO-003), so the parts of the panels that choose
 * people are the workspace's: the protection panel of Sheets keeps its frame, and the permission dialog and panel of
 * Docs, Slides, Bases and Boards are drawn here over the SDK's services. The server decides everything that is saved.
 *
 * What the SDK draws without asking its registry of components stays the SDK's: the shield button on a Base record's
 * page and dashboard, in a whiteboard's object list and on some shapes opens the SDK's own dialog, whose list is who
 * may edit the file. File › Protected parts (ProtectedParts.tsx) has the picker for every part.
 */

/** A subject in the id the editors' panels use for a collaborator, as the server reads and writes it (parts.ts). */
const collaboratorOf = ({ subject, name, picture }: NamedSubject): ICollaborator => {
  const id = subject.kind === "user" ? subject.id : `${subject.kind}:${"id" in subject ? subject.id : ""}`;
  return { id, role: UnitRole.Editor, subject: { userID: id, name, avatar: picture ?? "" } } as ICollaborator;
};
const namedOf = (collaborator: ICollaborator): NamedSubject => {
  const id = collaborator.subject?.userID || collaborator.id;
  const at = id.indexOf(":");
  const subject = (at < 0 ? { kind: "user", id } : id.startsWith("members:") ? { kind: "members" } : { kind: id.slice(0, at), id: id.slice(at + 1) }) as Subject;
  return { subject, name: collaborator.subject?.name || id, picture: collaborator.subject?.avatar || undefined };
};
const sameAs = (entry: ICollaborator) => (other: ICollaborator) => other.id === entry.id;

function Chosen({ value, among, disabled, onChange }: { value: ICollaborator[]; among: string[]; disabled?: boolean; onChange: (next: ICollaborator[]) => void }) {
  return <PartPeople named={value.map(namedOf)} among={among} disabled={disabled}
    onAdd={(picked) => { const next = collaboratorOf(picked); if (!value.some(sameAs(next))) onChange([...value, next]); }}
    onRemove={(gone) => onChange(value.filter((entry) => !sameAs(collaboratorOf(gone))(entry)))}/>;
}

/** Who has the file, offered first by the picker. */
function useAmong(injector: Injector, unitId: string) {
  const [among, setAmong] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void injector.get(IAuthzIoService).listCollaborators({ unitID: unitId, objectID: unitId })
      .then((found) => { if (live) setAmong(found.map((entry) => entry.subject?.userID || entry.id).filter((id) => !id.includes(":"))); }, () => undefined);
    return () => { live = false; };
  }, [injector, unitId]);
  return among;
}

const reaches = ["owner", "members", "all"] as const;

/** The permission dialog of Docs, Slides, Bases and Boards. The SDK opens it and closes it (`openObjectPermissionDialog`). */
function permissionDialog(injector: Injector) {
  return function PartDialog({ target, name, commandId, exists, onClose }: IObjectPermissionButtonProps & { onClose: () => void }) {
    const permissions = injector.get(ObjectPermissionService);
    const t = useT();
    const among = useAmong(injector, target.unitId);
    const [policy, setPolicy] = useState<IObjectPermissionPolicy>();
    const [can, setCan] = useState({ manage: false, remove: false, made: false });
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    useEffect(() => {
      let live = true;
      void Promise.all([permissions.read(target), permissions.canManage(target), permissions.canDelete(target)]).then(([read, manage, remove]) => {
        if (!live) return;
        const made = permissions.hasPolicy(target);
        // A new protection starts as one that keeps others out: one open to everyone would protect nothing.
        // One that names nobody beside its maker and the file's owner is said so, not as a choice of people still to make.
        setPolicy((made || remove) && !(read.edit === "members" && !read.collaborators.length) ? read : { ...read, edit: "owner" });
        setCan({ manage, remove, made });
      }, () => { if (live) setError("office.parts.failed"); });
      return () => { live = false; };
    // The SDK keeps one target for as long as the dialog is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    async function save(remove: boolean) {
      if (!policy || busy) return;
      setBusy(true);
      setError("");
      try {
        if (exists && !exists()) throw new Error("The object is gone.");
        const done = await injector.get(ICommandService).executeCommand(commandId, {
          unitId: target.unitId, objectId: target.objectId, action: UnitAction.Edit, value: policy.edit === "all", policy: remove ? undefined : policy, remove,
        });
        if (!done) throw new Error("The change was refused.");
        onClose();
      } catch {
        setError("office.parts.failed");
        setBusy(false);
      }
    }
    const whole = target.objectId === target.unitId;
    const locked = !can.manage || busy;
    return <div className="part-dialog" onClick={(event) => event.stopPropagation()}>
      <p className="parts-name">{name}</p>
      {!policy && !error && <LoadingBar label={t("office.parts.loading")}/>}
      {policy && <>
        {!can.manage && <p className="parts-hint">{t("office.parts.notYours")}</p>}
        <fieldset disabled={locked}>
          <legend>{t("office.parts.whoEdits")}</legend>
          {reaches.filter((reach) => !whole || reach !== "members").map((reach) => <label key={reach}>
            <input type="radio" name={`reach-${target.objectId}`} checked={policy.edit === reach} onChange={() => setPolicy({ ...policy, edit: reach })}/> {t(reach === "owner" && can.made ? "office.parts.reach.maker" : `office.parts.reach.${reach}`)}
          </label>)}
        </fieldset>
        {!whole && policy.edit === "members" && <Chosen value={policy.collaborators} among={among} disabled={locked} onChange={(collaborators) => setPolicy({ ...policy, collaborators })}/>}
      </>}
      {error && <p role="alert">{t(error)}</p>}
      <div className="dialog-actions">
        {can.remove && <button type="button" className="text-button" disabled={busy} onClick={() => void save(true)}>{t("office.parts.remove")}</button>}
        <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</button>
        <button type="button" className="primary" disabled={!policy || locked || (policy.edit === "members" && !policy.collaborators.length)} onClick={() => void save(false)}>{t("office.parts.save")}</button>
      </div>
    </div>;
  };
}

/** What a panel's rows are called, by the SDK's own texts for its objects. */
const objectTexts: Partial<Record<number, string>> = {
  [UnitObject.Document]: "document", [UnitObject.DocumentSection]: "section", [UnitObject.DocumentParagraph]: "paragraph", [UnitObject.DocumentEntity]: "entity",
  [UnitObject.Slide]: "presentation", [UnitObject.SlidePage]: "page", [UnitObject.SlideMaster]: "master", [UnitObject.SlideElement]: "entity",
  [UnitObject.Base]: "base", [UnitObject.BaseTable]: "table", [UnitObject.BaseField]: "field", [UnitObject.BaseRecord]: "record", [UnitObject.BaseView]: "view",
  [UnitObject.Board]: "board", [UnitObject.BoardElement]: "entity",
};
const PAGE = 50;

/** The permission panel: the objects that can be protected, each opening the dialog above. */
function permissionPanel(injector: Injector) {
  return function PartPanel({ unitId, getTargets }: { unitId: string; getTargets: () => Iterable<IObjectPermissionButtonProps> }) {
    const permissions = injector.get(ObjectPermissionService);
    const texts = injector.get(LocaleService);
    const t = useT();
    const [query, setQuery] = useState("");
    const [limit, setLimit] = useState(PAGE);
    const [, drawAgain] = useState(0);
    useEffect(() => {
      const subscription = permissions.changed$.subscribe(() => drawAgain((count) => count + 1));
      return () => subscription.unsubscribe();
    }, [permissions]);
    const called = (type: number) => texts.t(`ui.objectPermission.${objectTexts[type] ?? "entity"}`);
    const shown: IObjectPermissionButtonProps[] = [];
    let more = false;
    let at = 0;
    for (const item of getTargets()) {
      // Who may edit the file as a whole is Share's.
      if (item.target.objectId === unitId) continue;
      at += 1;
      const name = texts.t("ui.objectPermission.objectName", called(item.target.objectType), item.name || String(at));
      if (!permissions.supports(item.target) || !name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) continue;
      if (shown.length === limit) { more = true; break; }
      shown.push({ ...item, name });
    }
    return <div className="part-panel">
      <input type="search" value={query} placeholder={texts.t("ui.objectPermission.search")} aria-label={texts.t("ui.objectPermission.search")}
        onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }}/>
      <ul>{shown.map((item) => <li key={`${item.target.objectType}/${item.target.objectId}`}>
        <span>{item.name}</span>
        {permissions.hasPolicy(item.target) && <span className="part-mark">{t("office.parts.protected")}</span>}
        <button type="button" className="text-button" disabled={!permissions.canView(item.target)} onClick={() => openObjectPermissionDialog(injector, item)}>{t("office.parts.change")}</button>
      </li>)}</ul>
      {!shown.length && <p className="parts-hint">{texts.t("ui.objectPermission.empty")}</p>}
      {more && <button type="button" className="text-button" onClick={() => setLimit(limit + PAGE)}>{texts.t("ui.objectPermission.loadMore")}</button>}
    </div>;
  };
}

/** The part of Sheets' protection panel that says who may edit. */
async function sheetPeople(injector: Injector, unitId: string) {
  const { SheetPermissionUserManagerService } = await import("@univerjs/sheets-ui");
  return function SheetPartPeople({ editState, onEditStateChange, permissionId }: { editState?: string; onEditStateChange: (next: never) => void; permissionId?: string }) {
    // Asked for as the panel is drawn: the editor's own services are not there yet when this is registered.
    const chosen = injector.get(SheetPermissionUserManagerService);
    const authz = injector.get(IAuthzIoService);
    const t = useT();
    const among = useAmong(injector, unitId);
    const [people, setPeople] = useState<ICollaborator[]>([]);
    useEffect(() => {
      const subscription = chosen.selectUserList$.subscribe(setPeople);
      return () => subscription.unsubscribe();
    }, [chosen]);
    useEffect(() => {
      let live = true;
      const show = (editors: ICollaborator[]) => { chosen.setSelectUserList(editors); chosen.setOldCollaboratorList(editors); };
      if (!permissionId) show([]);
      else void authz.listCollaborators({ objectID: permissionId, unitID: unitId }).then((found) => {
        if (!live) return;
        const editors = found.filter((entry) => entry.role === UnitRole.Editor);
        if (editors.length) onEditStateChange("designedUserCanEdit" as never);
        show(editors);
      }, () => undefined);
      return () => { live = false; };
    // The panel draws this part anew for another protection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [permissionId]);
    const named = editState === "designedUserCanEdit";
    return <div className="part-dialog">
      <fieldset>
        <legend>{t("office.parts.whoEdits")}</legend>
        <label><input type="radio" name="part-reach" checked={!named} onChange={() => onEditStateChange("onlyMe" as never)}/> {t(permissionId ? "office.parts.reach.maker" : "office.parts.reach.owner")}</label>
        <label><input type="radio" name="part-reach" checked={named} onChange={() => onEditStateChange("designedUserCanEdit" as never)}/> {t("office.parts.reach.members")}</label>
      </fieldset>
      {named && <Chosen value={people} among={among} onChange={(next) => chosen.setSelectUserList(next)}/>}
    </div>;
  };
}

/** Puts the workspace's picker of people into an editor's protection panels. Called once, before the document loads. */
export async function sharedPartPeople(univer: Univer, kind: OfficeKind, unitId: string) {
  const injector = univer.__getInjector();
  const components = injector.get(ComponentManager);
  const replace = (name: string, component: ComponentType<never>) => {
    const registered = components.register(name, component, { override: true });
    univer.onDispose(() => registered.dispose());
  };
  if (kind === "sheet") {
    const { UNIVER_SHEET_PERMISSION_USER_PART } = await import("@univerjs/sheets-ui");
    const SheetPartPeople = await sheetPeople(injector, unitId);
    replace(UNIVER_SHEET_PERMISSION_USER_PART, SheetPartPeople);
    return;
  }
  // The names `openObjectPermissionDialog` and `openObjectPermissionPanel` open, which the SDK does not export.
  replace("ui.object-permission-dialog", permissionDialog(injector));
  replace("ui.object-permission-panel", permissionPanel(injector));
}
