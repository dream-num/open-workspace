import { SelectControl } from "../ui/Select";
import { useEffect, useId, useState } from "react";
import type { SendingRole } from "@open-workspace/core/file-sending";
import type { Department } from "@open-workspace/core/departments";
import { chatRoles, roleMessage } from "./permissions";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { Recipient } from "@open-workspace/core/recipient";
import { useSession } from "../account";
import type { DeliveryItem } from "../apps";
import { callCapability } from "../capabilities";
import { useT } from "../i18n";
import { loadSkinPart } from "../interface";
import { RecipientPicker, recipientKey } from "../people/RecipientPicker";
import { errorText } from "../shell";
import { filesChanged } from "../storage";
import { Building, Users, UserPlus, X } from "../ui/icons";
import "./send.css";

void loadSkinPart("sharing");

const channels = { person: UserPlus, room: Users, department: Building };
type Channel = keyof typeof channels;
type Access = "reply" | SendingRole | "unchanged";

export function SendPanel({ item, busy, setBusy, onClose }: {
  item: DeliveryItem; busy: boolean; setBusy(value: boolean): void; onClose(): void;
}) {
  const t = useT();
  const title = useId();
  const principal = useSession()?.principal;
  const [sender, setSender] = useState<{ user: string; workspace: string }>();
  useEffect(() => {
    if (principal?.workspace && !sender) setSender({ user: principal.user.id, workspace: principal.workspace.id });
  }, [principal, sender]);
  const { file, publication } = item;
  const [channel, setChannel] = useState<Channel>("person");
  const [targets, setTargets] = useState<Recipient[]>([]);
  const target = targets[0];
  const [delivered, setDelivered] = useState(0);
  const [departments, setDepartments] = useState<Department[]>();
  const [note, setNote] = useState("");
  const [failure, setFailure] = useState("");
  const [sent, setSent] = useState("");
  const [batch, setBatch] = useState(() => crypto.randomUUID());
  const roles = chatRoles(item);
  const defaultAccess = publication ? "reply" : "unchanged";
  const [access, setAccess] = useState<Access>(defaultAccess);
  function choose(next: Recipient[]) {
    setTargets(next);
    setBatch(crypto.randomUUID());
    setFailure("");
    setAccess(defaultAccess);
    setDelivered(0);
  }
  function add(recipient: Recipient) {
    if (recipient.id && !targets.some((entry) => recipientKey(entry) === recipientKey(recipient))) choose([...targets, recipient]);
  }
  function remove(recipient: Recipient) {
    choose(targets.filter((entry) => recipientKey(entry) !== recipientKey(recipient)));
  }
  const remainingDepartments = departments?.filter((dep) => !targets.some((entry) => entry.id === dep.chatSpaceId));
  const departmentPrompt = targets.length ? "workspace.send.moreDepartments" : "workspace.send.chooseDepartment";
  const reply = access === "reply";
  const attached = reply ? undefined : file;
  const link = reply ? publication?.reply : publication?.manage;
  const text = [note.trim(), link && location.origin + "/" + link].filter(Boolean).join("\n");
  const granting = access !== "unchanged" && access !== "reply";
  const blocked = busy || (granting && !roles.includes(access)) || !sender || sender.workspace !== principal?.workspace?.id || sender.user !== principal?.user.id || (reply ? !link : !file) || !target?.id;
  useEffect(() => {
    if (channel !== "department") return;
    let live = true;
    void callCapability<{ departments: Department[] }>("organization.department.list", {}).then(result => {
      if (live) setDepartments(result.departments.filter(dep => dep.chatSpaceId));
    }, error => { if (live) setFailure(errorText(error)); });
    return () => { live = false; };
  }, [channel]);
  useEffect(() => {
    setBatch(crypto.randomUUID());
    setFailure("");
  }, [access, note, channel]);

  async function send() {
    if (blocked || !sender) return;
    setBusy(true);
    setFailure("");
    let completed = 0;
    try {
      // A stable id per destination makes a retry safe even if the server accepted the last message.
      for (const recipient of targets) {
        const conversation = recipient.kind === "member"
          ? (await callCapability<{ id: string }>("chat.conversation.create", { kind: "direct", people: [recipient.id] })).id
          : recipient.id!;
        await callCapability("chat.message.send", {
          conversation, text, id: batch + "-" + (delivered + completed), expectedWorkspace: sender.workspace, expectedUser: sender.user,
          ...(attached && { files: [attached.id], share: granting ? access : undefined }),
        });
        completed++;
        if (completed === targets.length) setSent(conversation);
      }
    } catch (error) {
      if (completed) setTargets(targets.slice(completed));
      setFailure(errorText(error));
    } finally {
      if (completed) {
        setDelivered(delivered + completed);
        filesChanged();
      }
      setBusy(false);
    }
  }

  const unpublished = Boolean(publication && !publication.reply);
  const options: Access[] = unpublished ? roles : [defaultAccess, ...roles];
  const label = (role: Access) => {
    if (role === "reply") return t("workspace.send.reply");
    if (role === "unchanged") return t("workspace.send.noChange");
    return t(roleMessage(role, item.access));
  };
  const description = (role: Access) => {
    if (role === "reply") return t(publication?.reply ? "workspace.send.restricted" : "workspace.send.unpublished");
    if (role === "unchanged") return t("workspace.send.sameHint");
    const hints = { viewer: "workspace.send.viewHint", commenter: "workspace.send.commentHint", editor: "workspace.send.editHint" };
    return t(item.access?.hints?.[role] ?? hints[role]);
  };
  return <div className="sh-send">
    {sent ? <>
      <p role="status">{delivered > 1 ? t("workspace.send.sentCount", { count: delivered }) : t("workspace.send.success", { name: target?.name ?? "" })}</p>
      <div className="sh-foot">
        <button type="button" className="sh-text" onClick={onClose}>{t("workspace.share.done")}</button>
        {delivered === 1 && <button type="button" className="sh-filled" onClick={() => { onClose(); location.hash = conversationRoute(sent); }}>{t("workspace.send.open")}</button>}
      </div>
    </> : <>
      <div className="sh-channels" role="group" aria-label={t("workspace.send.start")}>
        {(Object.keys(channels) as Channel[]).map(key => {
          const Icon = channels[key];
          return <button key={key} type="button" aria-pressed={channel === key} disabled={busy}
            onClick={() => { if (key !== channel) { choose([]); setChannel(key); } }}>
            <Icon size={19}/>{t(`workspace.send.${key}`)}
          </button>;
        })}
      </div>
      <div className="sh-caption">{t(channel === "department" ? "workspace.send.department" : channel === "room" ? "workspace.send.room" : "workspace.send.recipient")}</div>
      {channel === "department" ? <>
        {targets.length > 0 && <div className="sh-departments">
          {targets.map((entry) => <span key={entry.id} className="sh-chip">{entry.name}
            <button type="button" disabled={busy} aria-label={t("workspace.send.remove", { name: entry.name })} onClick={() => remove(entry)}><X size={16}/></button>
          </span>)}
        </div>}
        {(!targets.length || remainingDepartments?.length !== 0) && <SelectControl disabled={busy || !departments?.length}
          aria-label={t("workspace.send.department")} value="" onChange={(event) => {
            const dep = remainingDepartments?.find((entry) => entry.chatSpaceId === event.target.value);
            if (dep?.chatSpaceId) add({ kind: "conversation", name: dep.name, id: dep.chatSpaceId });
          }}>
          <option value="">{t(!departments ? "workspace.picker.loading" : departments.length ? departmentPrompt : "workspace.send.noRooms")}</option>
          {remainingDepartments?.map((entry) => <option key={entry.id} value={entry.chatSpaceId!}>
            {entry.displayPath?.replace(/^\//, "") || entry.name}
          </option>)}
        </SelectControl>}
      </> : <div inert={busy}><RecipientPicker key={channel} kinds={[channel === "person" ? "member" : "conversation"]}
        label={t("workspace.send.choose")} placeholder={t("workspace.send.choose")} disabled={busy}
        chosen={targets} onPick={add} onRemove={remove} /></div>}
      {targets.some((entry) => entry.external) && <p className="sh-error">{t("workspace.send.external")}</p>}
      {unpublished && <p className="sh-impact" role="status">{t("workspace.send.unpublished")}</p>}
      {options.length > 0 && <fieldset className="sh-options" disabled={busy}>
        <legend className="sh-caption">{t("workspace.send.permission")}</legend>
        {options.map(role => <label className="sh-choice" key={role}>
          <input type="radio" name={title} checked={access === role} value={role} onChange={() => setAccess(role)}
            disabled={role === "reply" && !publication?.reply} aria-label={label(role)}/>
          <span>{label(role)}<small>{description(role)}</small></span>
        </label>)}
      </fieldset>}
      {granting && <p className={publication ? "sh-impact sh-sensitive" : "sh-impact"} aria-live="polite">
        {target ? t("workspace.send.grantSummary", { name: targets.length > 1 ? t("workspace.send.many", { count: targets.length }) : target.name, role: label(access) }) : t("workspace.send.choose")}
        {channel !== "person" && " " + t("workspace.send.follow")}
      </p>}
      <textarea rows={2} disabled={busy} maxLength={3000} aria-label={t("workspace.send.note")} placeholder={t("workspace.send.note")}
        value={note} onChange={e => setNote(e.target.value)} />
      {delivered > 0 && <p role="status">{t("workspace.send.partial", { count: delivered })}</p>}
      {failure && <p role="alert" className="sh-error">{failure}</p>}
      <div className="sh-foot">
        <button type="button" className="sh-text" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</button>
        <button type="button" disabled={blocked} className="sh-filled" onClick={() => void send()}>{t(granting ? "workspace.send.grant" : reply && !unpublished ? "workspace.send.sendReply" : "workspace.send.submit")}</button>
      </div>
    </>}
  </div>;
}
