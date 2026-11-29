import { forwardCopySettings } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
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
  return { settings: settings.filter(item => item.key === targetsKey || item.key === sizeKey), targets: targets.filter(target => target.can.files) };
}

export function ForwardPolicy() {
  const t = useT();
  const [data, setData] = useState<Awaited<ReturnType<typeof read>>>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [size, setSize] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  function show(next: Awaited<ReturnType<typeof read>>, changed?: string) {
    const saved = next.settings.find(item => item.key === targetsKey)?.effective.value;
    if (!changed || changed === targetsKey) setChosen(Array.isArray(saved) ? saved : []);
    if (!changed || changed === sizeKey) setSize(String(next.settings.find(item => item.key === sizeKey)?.effective.value ?? 0));
    setData(next);
  }
  useEffect(() => {
    let mounted = true;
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
  const targets = data?.settings.find(item => item.key === targetsKey);
  const limit = data?.settings.find(item => item.key === sizeKey);
  const all = chosen.includes("*");
  return <section aria-label={t("chat.forward.policy")}>
    <h2>{t("chat.forward.policy")}</h2>
    {error && <p role="alert">{error}</p>}
    {data && targets && limit && <>
      <fieldset disabled={busy || Boolean(targets.effective.locked)}>
        <legend>{t("chat.forward.policyTargets")}</legend>
        <label className="ch-check"><input type="checkbox" checked={all} onChange={() => setChosen(all ? [] : ["*"])}/>{t("chat.forward.policyAll")}</label>
        {data.targets.map(target => <label key={target.id} className="ch-check"><input type="checkbox" checked={all || chosen.includes(target.id)} disabled={all}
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
