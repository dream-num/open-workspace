import { useEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { ExternalLink, MessageSquare, Plus } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { GroupSpaceOption, GroupSpacePlan, GroupSpacePreview } from "@open-workspace/core/groups";
import { GroupPerson, useGroupPictures } from "./GroupRoster";
import "./group-spaces.css";

export type ChatChoice = "none" | "new" | "existing";
type Group = { id: string; name: string };

function useChatAvailable() {
  const session = useSession();
  const chat = appById("chat");
  return Boolean(session && chat && !turnedOff(chat, session.servicesOff) && session.principal?.workspace?.role !== "guest");
}

export function ChatChoiceField({ choice, change }: { choice: ChatChoice; change: (choice: ChatChoice) => void }) {
  const t = useT();
  const available = useChatAvailable();
  if (!available) return null;
  return <label className="grp-field">{t("organization.spaces.title")}
    <SelectControl aria-label={t("organization.spaces.title")} value={choice} onChange={event => change(event.target.value as ChatChoice)}>
      <option value="none">{t("organization.spaces.none")}</option>
      <option value="new">{t("organization.spaces.new")}</option>
      <option value="existing">{t("organization.spaces.existing")}</option>
    </SelectControl>
    {choice !== "none" && <small>{t("organization.spaces.afterCreate")}</small>}
  </label>;
}

function draft(group: Group, target?: GroupSpaceOption | "new"): GroupSpacePlan {
  const plan: GroupSpacePlan = { groupId: group.id, mode: "incremental", add: true, remove: true };
  if (target === "new") return { ...plan, name: group.name.slice(0, 128) };
  return target ? { ...plan, conversation: target.id, ...target.link } : plan;
}

function Impact({ preview, unlink, confirmed, change }: {
  preview: GroupSpacePreview; unlink: boolean; confirmed: boolean; change: (value: boolean) => void;
}) {
  const t = useT();
  const pictures = useGroupPictures(preview.removing.map(user => user.id));
  const counts: [string, number][] = [
    [t("organization.spaces.matched"), preview.existing],
    [t(preview.invite ? "organization.spaces.inviting" : "organization.spaces.adding"), preview.adding],
    [t("organization.spaces.keeping"), preview.keeping], [t("organization.spaces.removing"), preview.removing.length],
  ];
  return <div className="og-space-impact" aria-live="polite">
    <dl>{counts.slice(unlink ? 2 : 0).map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{t("organization.spaces.count", { count })}</dd></div>)}</dl>
    {!unlink && <p>{t("organization.spaces.history")}</p>}
    {preview.removing.length > 0 && <div className="og-space-warning">
      <strong>{t("organization.spaces.reviewRemoval")}</strong>
      <ul>{preview.removing.map(user => <li key={user.id}><GroupPerson id={user.id} name={user.name} picture={pictures.get(user.id)} size={24}/></li>)}</ul>
      <label><Checkbox checked={confirmed} onChange={event => change(event.target.checked)}/>{t("organization.spaces.confirmRemoval")}</label>
    </div>}
  </div>;
}

export function GroupSpaces({ group, initial }: { group: Group; initial?: string }) {
  const available = useChatAvailable();
  return available ? <SpaceLinks key={group.id} group={group} initial={initial}/> : null;
}

function SpaceLinks({ group, initial }: { group: Group; initial?: string }) {
  const t = useT();
  const [rooms, setRooms] = useState<GroupSpaceOption[]>();
  const [plan, setPlan] = useState<GroupSpacePlan>();
  const [preview, setPreview] = useState<GroupSpacePreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requested = useRef(initial);
  const [reload, setReload] = useState(0);
  const { id, name } = group;
  useEffect(() => {
    let current = true;
    void callCapability<GroupSpaceOption[]>("chat.spacegroup.list", { groupId: id }).then(list => {
      if (!current) return;
      setRooms(list);
      if (!reload && (requested.current === "new" || requested.current === "existing") && !list.some(room => room.link)) {
        setPlan(draft({ id, name }, requested.current === "new" ? "new" : undefined));
      }
    }, () => { if (current) setError(t("organization.spaces.loadError")); });
    return () => { current = false; };
  }, [id, name, reload, t]);

  const selected = rooms?.find(room => room.id === plan?.conversation);
  const unlink = plan?.mode === "unlink";
  const strict = plan?.mode === "strict";
  const choices = rooms?.filter(room => !room.link) ?? [];
  const creating = plan?.name !== undefined;
  const needsChoice = !creating && !plan?.conversation;
  const hint = strict ? "organization.spaces.strictHint" :
    selected?.link && !plan?.add ? "organization.spaces.pausedHint" :
    selected?.exclusive === false ? "organization.spaces.sharedHint" : "organization.spaces.incrementalHint";
  function edit(next?: GroupSpacePlan) {
    requested.current = undefined;
    setPlan(next);
    setPreview(undefined);
    setError("");
    setNotice("");
    setConfirmed(false);
  }

  async function review(next: GroupSpacePlan) {
    edit(next);
    setBusy(true);
    try {
      setPreview(await callCapability<GroupSpacePreview>("chat.spacegroup.preview", next));
    } catch (cause) {
      setError(t(cause instanceof CapabilityRefusal && cause.code === "forbidden" ? "organization.spaces.denied" : "organization.spaces.failed"));
    } finally { setBusy(false); }
  }

  async function apply() {
    if (!plan || !preview) return;
    setBusy(true);
    try {
      await callCapability("chat.spacegroup.apply", { ...plan, token: preview.token, confirmRemoval: confirmed });
      edit();
      setNotice(t(unlink ? "organization.spaces.unlinked" : "organization.spaces.saved"));
      setRooms(undefined);
      setReload(value => value + 1);
    } catch (cause) {
      edit(plan);
      setError(t(cause instanceof CapabilityRefusal && cause.code === "conflict" ? "organization.spaces.stale" : "organization.spaces.failed"));
    } finally { setBusy(false); }
  }

  return <section className="og-spaces" aria-label={t("organization.spaces.title")} aria-busy={busy}>
    <div className="og-space-row">
      <span className="og-space-icon"><MessageSquare size={20}/></span>
      <div className="og-space-text"><strong>{t("organization.spaces.title")}</strong><p>{t("organization.spaces.description")}</p></div>
      {!plan && rooms && <button type="button" onClick={() => edit(draft(group))}><Plus size={18}/>{t("organization.spaces.link")}</button>}
      {!rooms && error && <button type="button" onClick={() => { edit(); setReload(value => value + 1); }}>{t("organization.spaces.retry")}</button>}
    </div>
    {notice ? <p role="status">{notice}</p> : !rooms && !error && <LoadingBar label={t("organization.loading")}/>}
    {!plan && rooms?.filter(room => room.link).map(room => <div key={room.id} className="og-space-row og-space-linked">
      <div className="og-space-text"><a href={`#/chat/c/${encodeURIComponent(room.id)}`}>{room.name}<ExternalLink size={16}/></a>
        <p>{t(room.link?.mode === "strict" ? "organization.spaces.strict" : "organization.spaces.incremental")}</p>
      </div>
      <button type="button" onClick={() => edit(draft(group, room))}>{t("organization.spaces.configure")}</button>
      <button type="button" onClick={() => void review({ ...draft(group, room), mode: "unlink" })}>{t("organization.spaces.unlink")}</button>
    </div>)}
    {plan && <fieldset disabled={busy}>
      {(preview || selected?.link) && <strong>{t(unlink ? "organization.spaces.unlinkTitle" : "organization.spaces.reviewTitle", { name: selected?.name ?? plan.name ?? "" })}</strong>}
      {!preview && !unlink && <>
        {!selected?.link && <>
          <label className="og-space-field">{t("organization.spaces.destination")}
            <SelectControl aria-label={t("organization.spaces.destination")} value={creating ? "new" : plan.conversation ?? ""}
              onChange={event => edit(draft(group, event.target.value === "new" ? "new" : choices.find(room => room.id === event.target.value)))}>
              <option value="" disabled>{t("organization.spaces.choose")}</option>
              <option value="new">{t("organization.spaces.new")}</option>
              {choices.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
            </SelectControl>
          </label>
          {!choices.length && <p>{t("organization.spaces.noOptions")}</p>}
          {creating && <label className="og-space-field">{t("organization.spaces.name")}
            <input maxLength={128} value={plan.name} onChange={event => edit({ ...plan, name: event.target.value })}/>
          </label>}
        </>}
      </>}
      {!preview && !unlink && !needsChoice && <>
        <label className="og-space-field">{t("organization.spaces.mode")}
          <SelectControl aria-label={t("organization.spaces.mode")} value={plan.mode} onChange={event => edit({ ...plan, mode: event.target.value as GroupSpacePlan["mode"] })}>
            <option value="incremental">{t("organization.spaces.incremental")}</option>
            <option value="strict" disabled={selected?.exclusive === false}>{t("organization.spaces.strict")}</option>
          </SelectControl>
        </label>
        <p>{t(hint)}</p>
        {!strict && <div className="og-space-checks">
          <label><Checkbox checked={plan.add} onChange={event => edit({ ...plan, add: event.target.checked })}/>{t("organization.spaces.add")}</label>
          <label><Checkbox checked={plan.remove} onChange={event => edit({ ...plan, remove: event.target.checked })}/>{t("organization.spaces.remove")}</label>
        </div>}
      </>}
      {unlink && <p>{t("organization.spaces.unlinkHint")}</p>}
      {preview && !unlink && <p>{t(hint)}</p>}
      {preview && <Impact preview={preview} unlink={unlink} confirmed={confirmed} change={setConfirmed}/>}
      {error && <p role="alert">{error}</p>}
      <div className="og-space-actions">
        <button type="button" onClick={() => edit()}>{t("organization.cancel")}</button>
        {preview && !unlink && <button type="button" onClick={() => edit(plan)}>{t("organization.groups.previous")}</button>}
        {preview ? <button type="button" className={preview.removing.length ? "danger" : "primary"}
          disabled={Boolean(preview.removing.length && !confirmed)} onClick={() => void apply()}>
          {t(unlink ? "organization.spaces.unlink" : "organization.spaces.confirm")}</button> :
          <button type="button" className="primary" disabled={!plan.conversation && !plan.name?.trim()} onClick={() => void review(plan)}>
            {t("organization.spaces.preview")}</button>}
      </div>
    </fieldset>}
    {!plan && error && <p role="alert">{error}</p>}
  </section>;
}
