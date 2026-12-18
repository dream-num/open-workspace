import { useRef, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Banner } from "@open-workspace/client-core/ui/Banner";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { Mail, RotateCcw, ShieldCheck, Upload, Users } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  groupArchiveVisibilities, groupJoinPolicies, groupModerationPolicies, groupPostPolicies,
  type GroupDetail, type GroupSettingsValues,
} from "@open-workspace/core/groups";
import { GroupAvatar } from "@open-workspace/client-core/people/GroupCard";
import { GroupError } from "./GroupActions";
import { useGroupCard } from "./GroupRoster";

export function AvatarEditor({ id, name, savedPicture, value, change, reading, setReading, revision }: {
  id?: string; name: string; savedPicture?: string; value?: string | null; change: (value: string | null | undefined) => void;
  reading: boolean; setReading: (busy: boolean) => void; revision?: number;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const card = useGroupCard(id ?? "", revision);
  const [error, setError] = useState("");
  const picture = value === undefined ? savedPicture : value ? "data:image/png;base64," + value : undefined;

  async function choose(file: File) {
    setError("");
    if (!["image/jpeg", "image/webp", "image/png"].includes(file.type) || file.size > 5 * 1024 * 1024) {
      setError(t("organization.groups.avatarError"));
      return;
    }
    setReading(true);
    try {
      const image = await createImageBitmap(file);
      try {
        const side = Math.min(image.width, image.height);
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 96;
        const context = canvas.getContext("2d");
        if (!context) throw new Error();
        context.imageSmoothingQuality = "high";
        context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 96, 96);
        change(canvas.toDataURL("image/png").split(",")[1]);
      } finally {
        image.close();
      }
    } catch {
      setError(t("organization.groups.avatarError"));
    } finally {
      setReading(false);
    }
  }

  return <div className="grp-photo" aria-busy={reading}>
    <GroupAvatar group={{ id: id ?? "", name, picture, members: card?.members }} size={64}/>
    <div>
      <strong>{t("organization.groups.avatar")}</strong>
      <p className="grp-meta">{t("organization.groups.avatarHint")}</p>
      <input hidden type="file" ref={input} accept="image/png,image/jpeg,image/webp" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void choose(file);
      }}/>
      <Button variant="outlined" size="sm" icon={Upload} disabled={reading} onClick={() => input.current?.click()}>
        {t("organization.groups.uploadAvatar")}
      </Button>
      {picture && <Button size="sm" icon={RotateCcw} disabled={reading}
        onClick={() => { setError(""); change(savedPicture ? null : undefined); }}>{t("organization.groups.resetAvatar")}</Button>}
      <GroupError message={error}/>
    </div>
  </div>;
}

export function GroupPolicies({ value, change, automatic, locked }: {
  value: GroupSettingsValues; change: (settings: GroupSettingsValues) => void; automatic?: boolean; locked?: boolean;
}) {
  const t = useT();
  return <>
    <div className="grp-form-grid">
      <label className="grp-field">{t("organization.groups.settings.joinPolicy")}
        <SelectControl value={automatic ? "invited_only" : value.joinPolicy} disabled={automatic}
          onChange={e => change({ ...value, joinPolicy: e.target.value as GroupSettingsValues["joinPolicy"] })}>
          {groupJoinPolicies.map(p => <option key={p} value={p} disabled={p === "open" && locked}>{t(`organization.groups.joinPolicy.${p}`)}</option>)}
        </SelectControl>
      </label>
      <label className="grp-field">{t("organization.groups.settings.archiveVisibility")}
        <SelectControl value={value.archiveVisibility}
          onChange={e => change({ ...value, archiveVisibility: e.target.value as GroupSettingsValues["archiveVisibility"] })}>
          {groupArchiveVisibilities.map(p => <option key={p} value={p}>{t(`organization.groups.archiveVisibility.${p}`)}</option>)}
        </SelectControl>
      </label>
      <label className="grp-field">{t("organization.groups.settings.postPolicy")}
        <SelectControl value={value.postPolicy}
          onChange={e => change({ ...value, postPolicy: e.target.value as GroupSettingsValues["postPolicy"] })}>
          {groupPostPolicies.map(p => <option key={p} value={p}>{t(`organization.groups.postPolicy.${p}`)}</option>)}
        </SelectControl>
      </label>
      <label className="grp-field">{t("organization.groups.settings.moderationPolicy")}
        <SelectControl value={value.moderationPolicy}
          onChange={e => change({ ...value, moderationPolicy: e.target.value as GroupSettingsValues["moderationPolicy"] })}>
          {groupModerationPolicies.map(p => <option key={p} value={p}>{t(`organization.groups.moderationPolicy.${p}`)}</option>)}
        </SelectControl>
      </label>
    </div>
    <label className="grp-check"><Checkbox checked={value.discoverable} onChange={e => change({ ...value, discoverable: e.target.checked })}/>
      {t("organization.groups.settings.discoverable")}</label>
    <label className="grp-check"><Checkbox checked={value.collaborativeInbox} onChange={e => change({ ...value, collaborativeInbox: e.target.checked })}/>
      {t("organization.groups.settings.collaborativeInbox")}</label>
    {value.collaborativeInbox && <span className="grp-meta">{t("organization.groups.inboxHint")}</span>}
  </>;
}

export function SettingsTab({ group, isOrgAdmin, onSaved }: {
  group: GroupDetail; isOrgAdmin: boolean; onSaved: (group: GroupDetail) => void;
}) {
  const t = useT();
  const [name, setName] = useState(group.name);
  const [email, setEmail] = useState(group.email ?? "");
  const [description, setDescription] = useState(group.description ?? "");
  const [avatar, setAvatar] = useState<string | null>();
  const [reading, setReading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [settings, setSettings] = useState(group.settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const department = Boolean(group.departmentId);
  const changes = Object.fromEntries(Object.entries(settings).filter(([key, value]) => value !== group.settings[key as keyof GroupSettingsValues]));
  const dirty = avatar !== undefined || name.trim() !== group.name || email.trim() !== (group.email ?? "") || description.trim() !== (group.description ?? "") ||
    Object.keys(changes).length > 0;

  function reset(current: GroupDetail) {
    setAvatar(undefined);
    setName(current.name);
    setDescription(current.description ?? "");
    setEmail(current.email ?? "");
    setSettings(current.settings);
    setError("");
    setSaved(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!dirty || busy || reading) return;
    setBusy(true);
    setError("");
    try {
      const updated = await callCapability<GroupDetail>("organization.group.settings.update", {
        id: group.id,
        ...(!department && name.trim() !== group.name ? { name: name.trim() } : {}),
        ...(!department && email.trim() !== (group.email ?? "") ? { email: email.trim() || null } : {}),
        ...(!department && description.trim() !== (group.description ?? "") ? { description: description.trim() || null } : {}),
        ...(avatar !== undefined ? { avatarPng: avatar } : {}),
        settings: changes,
      });
      onSaved(updated);
      setRevision(n => n + 1);
      reset(updated);
      setSaved(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return <form className="grp-panel grp-settings" onSubmit={event => void submit(event)} onChange={() => setSaved(false)}>
    <fieldset disabled={busy}>
      <legend><Users size={20}/>{t("organization.groups.groupDetails")}</legend>
      <AvatarEditor id={group.id} name={name} savedPicture={group.picture} value={avatar} revision={revision} reading={reading} setReading={setReading}
        change={value => { setAvatar(value); setSaved(false); }}/>
      {department && <span className="grp-meta">{t("organization.groups.departmentManaged")}</span>}
      <div className="grp-form-grid">
        <label className="grp-field">{t("organization.name")}<input value={name} readOnly={department} onChange={e => setName(e.target.value)} maxLength={160} required/></label>
        <label className="grp-field">{t("organization.groups.address")}<input type="email" readOnly={department} value={email} onChange={e => setEmail(e.target.value)}/></label>
      </div>
      <label className="grp-field">{t("organization.description")}<textarea rows={2} maxLength={1000} readOnly={department} value={description} onChange={e => setDescription(e.target.value)}/></label>
    </fieldset>
    <fieldset disabled={busy}>
      <legend><ShieldCheck size={20}/>{t("organization.groups.joinSettings")}</legend>
      <GroupPolicies value={settings} change={setSettings} automatic={group.automatic} locked={group.membershipLocked && !isOrgAdmin}/>
    </fieldset>
    <fieldset disabled={busy}>
      <legend><Mail size={20}/>{t("organization.groups.delivery")}</legend>
      <label className="grp-check"><Checkbox checked={Boolean(email.trim()) && settings.distributionEnabled} disabled={!email.trim()}
        onChange={e => setSettings({ ...settings, distributionEnabled: e.target.checked })}/>{t("organization.groups.settings.distributionEnabled")}</label>
      {!email.trim() && <span className="grp-meta">{t("organization.groups.noMail")}</span>}
    </fieldset>
    <GroupError message={error}/>
    <div className="grp-row-end grp-save">
      {saved && <Banner tone="success">{t("organization.saved")}</Banner>}
      {dirty && <Button disabled={busy || reading} onClick={() => reset(group)}>{t("organization.cancel")}</Button>}
      <Button type="submit" variant="filled" disabled={busy || reading || !dirty || !name.trim()}>{t("organization.save")}</Button>
    </div>
  </form>;
}
