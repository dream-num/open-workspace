import { forwardCopySettings, forwardDestinationKey, forwardPolicySettings, setForwardDepartment } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { chatTargetCapabilities, type AdministeredTarget } from "@open-workspace/core/chat-platform-targets";
import type { ConfigValue, EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { targetName } from "@open-workspace/core/recipient";
import { useEffect, useState } from "react";

type Setting = { key: string; effective: EffectiveSetting; own?: StoredSettingState };
const { targets: targetsKey, maxBytes: sizeKey } = forwardCopySettings;

async function read() {
  const [settings, targets] = await Promise.all([
    callCapability<Setting[]>("admin.setting.list", { scope: "organization" }),
    callCapability<AdministeredTarget[]>(chatTargetCapabilities.list.id),
  ]);
  return { settings, targets };
}

type PolicyConversation = { id: string; name: string; kind: string; department?: string };

export function ForwardPolicy({ conversations, onBind, onConflict }: {
  conversations: PolicyConversation[]; onBind: (id: string, department: string | null) => void; onConflict: () => void;
}) {
  const t = useT();
  const [data, setData] = useState<Awaited<ReturnType<typeof read>>>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [size, setSize] = useState("");
  const [groups, setGroups] = useState<{ id: string; name: string }[]>();
  const [departments, setDepartments] = useState<string[]>([]);
  const [bindingSource, setBindingSource] = useState("");
  const [routes, setRoutes] = useState<string[]>([]);
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  function show(next: Awaited<ReturnType<typeof read>>, changed?: string) {
    const saved = next.settings.find(item => item.key === targetsKey)?.effective.value;
    if (!changed || changed === targetsKey) setChosen(Array.isArray(saved) ? saved : []);
    if (!changed || changed === sizeKey) setSize(String(next.settings.find(item => item.key === sizeKey)?.effective.value ?? 0));
    if (!changed || changed === forwardPolicySettings.departments) {
      const allowed = next.settings.find(item => item.key === forwardPolicySettings.departments)?.effective.value;
      setDepartments(Array.isArray(allowed) ? allowed : []);
    }
    if (!changed || changed === forwardPolicySettings.destinations) {
      const allowed = next.settings.find(item => item.key === forwardPolicySettings.destinations)?.effective.value;
      setRoutes(Array.isArray(allowed) ? allowed : []);
    }
    setData(next);
  }
  useEffect(() => {
    let mounted = true;
    void callCapability<{ id: string; name: string }[]>("organization.group.list", {}).then(
      list => { if (mounted) setGroups(list); }, failure => { if (mounted) setError(errorText(failure)); });
    void read().then(next => { if (mounted) show(next); }, failure => { if (mounted) setError(errorText(failure)); });
    return () => { mounted = false; };
  }, []);
  async function save(item: Setting, value: ConfigValue) {
    setBusy(true);
    setError("");
    try {
      await callCapability("admin.setting.change", { key: item.key, value, expectedVersion: item.own?.version ?? 0 });
    } catch (failure) { setError(errorText(failure)); }
    try { show(await read(), item.key); } catch (failure) { setData(undefined); setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  async function bind(room: PolicyConversation, department: string | null) {
    setBusy(true);
    setError("");
    try {
      await callCapability(setForwardDepartment.id, { conversation: room.id, expectedDepartment: room.department ?? null, department });
      onBind(room.id, department);
    } catch (failure) { setError(errorText(failure)); onConflict(); }
    finally { setBusy(false); }
  }
  const groupSetting = data?.settings.find(item => item.key === forwardPolicySettings.departments);
  const rooms = conversations.filter(room => room.kind === "space" || room.kind === "group");
  const bound = rooms.find(room => room.id === bindingSource) ?? rooms[0];
  const targets = data?.settings.find(item => item.key === targetsKey);
  const limit = data?.settings.find(item => item.key === sizeKey);
  const all = chosen.includes("*");
  const scope = data?.settings.find(item => item.key === forwardPolicySettings.scope);
  const guests = data?.settings.find(item => item.key === forwardPolicySettings.guests);
  const destinations = data?.settings.find(item => item.key === forwardPolicySettings.destinations);
  const selectedSource = source || conversations[0]?.id;
  return <section className="ch-forward-policy" aria-label={t("chat.forward.policy")}>
    <h2>{t("chat.forward.policy")}</h2>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {scope && guests && destinations && data && <fieldset disabled={busy}>
      <legend>{t("chat.rules.outsidePolicy")}</legend>
      <label>{t("chat.rules.eligibleSources")}<SelectControl value={String(scope.effective.value)} disabled={Boolean(scope.effective.locked)} onChange={event => void save(scope, event.target.value)}>
        {["all", "groups", "none"].map(value => <option key={value} value={value}>{t(`chat.rules.scope.${value}`)}</option>)}
      </SelectControl></label>
      {groups && groupSetting && scope.effective.value === "groups" && <fieldset disabled={Boolean(groupSetting.effective.locked)}>
        <legend>{t("chat.rules.departments")}</legend>
        {groups.map(group => <label key={group.id} className="ch-check"><input type="checkbox" checked={departments.includes(group.id)}
          onChange={event => setDepartments(event.target.checked ? [...departments, group.id] : departments.filter(id => id !== group.id))}/>{group.name}</label>)}
        <button type="button" className="text-button" onClick={() => void save(groupSetting, departments)}>{t("chat.rules.saveDepartments")}</button>
      </fieldset>}
      {groups && bound && <fieldset><legend>{t("chat.rules.departmentBinding")}</legend>
        <label className="ch-label">{t("chat.rules.bindingSource")}<SelectControl value={bound.id} onChange={event => setBindingSource(event.target.value)}>
          {rooms.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
        </SelectControl></label>
        <label className="ch-label">{t("chat.rules.department")}<SelectControl value={bound.department ?? ""} onChange={event => void bind(bound, event.target.value || null)}>
          <option value="">{t("chat.rules.unbound")}</option>
          {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </SelectControl></label>
      </fieldset>}
      <label className="ch-check"><input type="checkbox" checked={guests.effective.value === true} disabled={Boolean(guests.effective.locked)}
        onChange={event => void save(guests, event.target.checked)}/>{t("chat.rules.withGuests")}</label>
      <fieldset disabled={Boolean(destinations.effective.locked)}><legend>{t("chat.rules.perSource")}</legend>
        <label className="ch-check"><input type="checkbox" checked={routes.includes("*")} onChange={event => setRoutes(event.target.checked ? ["*"] : [])}/>{t("chat.rules.allTargets")}</label>
        {!routes.includes("*") && <><label>{t("chat.rules.source")}<SelectControl value={selectedSource ?? ""} onChange={event => setSource(event.target.value)}>
          {conversations.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
        </SelectControl></label>{selectedSource && data.targets.map(target => {
          const key = forwardDestinationKey(selectedSource, target.id);
          return <label className="ch-check" key={target.id}><input type="checkbox" checked={routes.includes(key)} onChange={event => setRoutes(event.target.checked ? [...routes, key] : routes.filter(route => route !== key))}/>{targetName(target.display)}</label>;
        })}</>}
        <button type="button" className="text-button" onClick={() => void save(destinations, routes)}>{t("chat.rules.saveRoutes")}</button>
      </fieldset>
    </fieldset>}
    {data && targets && limit && <>
      <fieldset disabled={busy || Boolean(targets.effective.locked)}>
        <legend>{t("chat.forward.policyTargets")}</legend>
        <label className="ch-check"><input type="checkbox" checked={all} onChange={() => setChosen(all ? [] : ["*"])}/>{t("chat.forward.policyAll")}</label>
        {data.targets.filter(target => target.can.files).map(target => <label key={target.id} className="ch-check"><input type="checkbox" checked={all || chosen.includes(target.id)} disabled={all}
          onChange={() => setChosen(chosen.includes(target.id) ? chosen.filter(id => id !== target.id) : [...chosen, target.id])}/>{targetName(target.display)}</label>)}
        <button type="button" className="text-button" onClick={() => void save(targets, chosen)}>{t("chat.forward.saveTargets")}</button>
      </fieldset>
      <form className="ad-form" onSubmit={event => { event.preventDefault(); if (size !== "") void save(limit, Number(size)); }}>
        <label>{t("chat.forward.policySize")}<input type="number" min={0} step={1} required disabled={busy || Boolean(limit.effective.locked)} value={size} onChange={event => setSize(event.target.value)}/></label>
        <button className="text-button" disabled={busy || Boolean(limit.effective.locked)}>{t("chat.forward.saveSize")}</button>
      </form>
    </>}
  </section>;
}
