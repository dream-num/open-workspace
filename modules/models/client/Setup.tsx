import { useEffect, useState } from "react";
import { refreshSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { getLocale, pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { Typed, type SetupStepProps } from "@open-workspace/client-core/setup";
import { setupCapabilities } from "@open-workspace/core/setup";

/*
 * The set-up's models steps (FR1; modules/models/DESIGN.md, "The set-up's models"): a model that works, kept once it
 * answered, with its answer as the agent's first words and only then the main model offered (SET-011, SUT-03); a model
 * for speech; the few features that matter, ticked as their modules propose and confirmed (SET-013, SUT-06). Each is
 * the capability a program calls; the key is never kept on the page after the call that sent it.
 */

interface Preset { id: string; name: string; address?: string; key: "required" | "optional"; description: string }
interface Ref { connection: string; model: string }
interface Model { connection: string; connectionName: string; model: string; name: string; capabilities: string[]; enabled: boolean }
interface Connected { connection: { id: string; name: string }; greeting: string; proposal: { main: Ref; fast?: Ref; vision?: Ref; speech?: Ref } }
interface Feature {
  id: string; name: string; description: string; translations?: Record<string, { name?: string; description?: string }>;
  sends: string[]; runs: "asked" | "itself"; proposed: boolean; enabled: boolean; withheld: boolean;
  uses: { role?: string; proposalFollowsRole?: boolean; model?: Ref; proposal?: Ref }[];
}

const key = (ref?: Ref) => ref ? `${ref.connection}/${ref.model}` : "";
const refOf = (value: string): Ref | undefined => {
  const at = value.indexOf("/");
  return at > 0 ? { connection: value.slice(0, at), model: value.slice(at + 1) } : undefined;
};
const reason = (failure: unknown) => failure instanceof CapabilityRefusal ? failure.message : failure instanceof Error ? failure.message : String(failure);

function Later({ later }: { later?: () => void }) {
  const t = useT();
  return later ? <button type="button" onClick={later}>{t("models.setup.later")}</button> : null;
}

/** A model that works (models.connection). */
export function Connection({ done, later, alive }: SetupStepProps) {
  const t = useT();
  const [presets, setPresets] = useState<Preset[]>([]);
  const [preset, setPreset] = useState("");
  const [secret, setSecret] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState<Connected>();
  const [models, setModels] = useState<Model[]>([]);
  const [main, setMain] = useState("");
  const [fast, setFast] = useState("");
  useEffect(() => {
    void callCapability<Preset[]>("models.preset.list").then((list) => { setPresets(list); setPreset((chosen) => chosen || list[0]?.id || ""); }, (failure) => setError(reason(failure)));
  }, []);
  const chosen = presets.find((entry) => entry.id === preset);

  async function connect() {
    setBusy(true);
    setError("");
    try {
      const answer = await callCapability<Connected>(setupCapabilities.connect.id, {
        preset, language: getLocale(), ...(secret.trim() ? { key: secret.trim() } : {}), ...(address.trim() ? { address: address.trim() } : {}),
      });
      // The key went to the server, which keeps it sealed: the page forgets it.
      setSecret("");
      setConnected(answer);
      setMain(key(answer.proposal.main));
      setFast(key(answer.proposal.fast));
      setModels((await callCapability<Model[]>("models.model.list", { connection: answer.connection.id })).filter((entry) => entry.enabled && entry.capabilities.includes("chat")));
      void refreshSession();
      alive();
    } catch (failure) {
      setError(reason(failure));
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    setBusy(true);
    setError("");
    try {
      await callCapability(setupCapabilities.main.id, { main: refOf(main), ...(refOf(fast) ? { fast: refOf(fast) } : {}) });
      done();
    } catch (failure) {
      setError(reason(failure));
      setBusy(false);
    }
  }

  return <section className="setup-step">
    <h1>{t("models.setup.connection.title")}</h1>
    <p className="setup-lead">{t("models.setup.connection.description")}</p>
    {error && <p className="setup-error" role="alert">{error}</p>}
    {!connected ? <form className="setup-step-form" noValidate onSubmit={(event) => { event.preventDefault(); void connect(); }}>
      <label className="setup-field"><span>{t("models.setup.provider")}</span>
        <select value={preset} onChange={(event) => {
          setPreset(event.target.value);
          setSecret("");
          setAddress("");
        }}>
          {presets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </label>
      {chosen && <p className="setup-note">{chosen.description}</p>}
      {chosen && !chosen.address && <label className="sign-in-field"><span>{t("models.setup.address")}</span>
        <input type="url" value={address} spellCheck={false} placeholder={t("models.setup.addressExample")} onChange={(event) => setAddress(event.target.value)}/>
      </label>}
      {chosen && <label className="sign-in-field"><span>{chosen.key === "required" ? t("models.setup.key") : t("models.setup.keyOptional")}</span>
        <input type="password" value={secret} autoComplete="off" spellCheck={false} onChange={(event) => setSecret(event.target.value)}/>
        <small>{t("models.setup.keyHint")}</small>
      </label>}
      <div className="setup-actions">
        <Later later={later}/>
        <button type="submit" className="primary" disabled={busy || !chosen || (chosen.key === "required" && !secret.trim())}>{busy ? t("models.setup.trying") : t("models.setup.connect")}</button>
      </div>
    </form> : <>
      <Typed text={connected.greeting}/>
      <h2>{t("models.setup.mainTitle")}</h2>
      <p className="setup-note">{t("models.setup.mainLead", { connection: connected.connection.name })}</p>
      <label className="setup-field"><span>{t("models.setup.main")}</span>
        <select value={main} onChange={(event) => setMain(event.target.value)}>
          {models.map((entry) => <option key={key(entry)} value={key(entry)}>{entry.name}</option>)}
        </select>
      </label>
      <details className="setup-fold">
        <summary>{t("models.setup.more")}</summary>
        <label className="setup-field"><span>{t("models.setup.fast")}</span>
          <select value={fast} onChange={(event) => setFast(event.target.value)}>
            <option value="">{t("models.setup.none")}</option>
            {models.map((entry) => <option key={key(entry)} value={key(entry)}>{entry.name}</option>)}
          </select>
        </label>
        <p className="setup-note">{t("models.setup.moreLead")}</p>
      </details>
      <div className="setup-actions">
        <button type="button" className="primary" disabled={busy || !refOf(main)} onClick={() => void confirm()}>{t("models.setup.confirmMain")}</button>
      </div>
    </>}
  </section>;
}

/** A model for speech (models.speech): the same connection may serve it. */
export function Speech({ done, later }: SetupStepProps) {
  const t = useT();
  const [models, setModels] = useState<Model[]>();
  const [chosen, setChosen] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void callCapability<Model[]>("models.model.list").then((list) => {
      const hearing = list.filter((entry) => entry.enabled && entry.capabilities.includes("transcription"));
      setModels(hearing);
      setChosen(hearing[0] ? key(hearing[0]) : "");
    }, (failure) => setError(reason(failure)));
  }, []);
  async function confirm() {
    setBusy(true);
    try { await callCapability(setupCapabilities.speech.id, { model: refOf(chosen) }); done(); } catch (failure) { setError(reason(failure)); setBusy(false); }
  }
  return <section className="setup-step">
    <h1>{t("models.setup.speech.title")}</h1>
    <p className="setup-lead">{t("models.setup.speech.description")}</p>
    {error && <p className="setup-error" role="alert">{error}</p>}
    {models && !models.length && <p>{t("models.setup.speech.none")}</p>}
    {models && models.length > 0 && <label className="setup-field"><span>{t("models.setup.speech.model")}</span>
      <select value={chosen} onChange={(event) => setChosen(event.target.value)}>
        {models.map((entry) => <option key={key(entry)} value={key(entry)}>{`${entry.name} · ${entry.connectionName}`}</option>)}
      </select>
    </label>}
    <div className="setup-actions">
      <Later later={later}/>
      <button type="button" className="primary" disabled={busy || !refOf(chosen)} onClick={() => void confirm()}>{t("models.setup.speech.confirm")}</button>
    </div>
  </section>;
}

/** The few features that matter (models.features): only what is ticked is turned on. */
export function Features({ done, later }: SetupStepProps) {
  const t = useT();
  const locale = useLocale();
  const fieldOf = (feature: Feature, field: "name" | "description") => {
    if (!feature.translations) return undefined;
    const map: Record<string, string> = {};
    for (const [tag, entry] of Object.entries(feature.translations)) if (entry[field] !== undefined) map[tag] = entry[field]!;
    return map;
  };
  const [features, setFeatures] = useState<Feature[]>();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [all, setAll] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void callCapability<{ features: Feature[] }>("models.feature.list").then(({ features: list }) => {
      const offered = list.filter((feature) => !feature.withheld && !feature.enabled);
      setFeatures(offered);
      // What its module proposes, and never what runs by itself (decision 0054).
      setTicked(new Set(offered.filter((feature) => feature.proposed && feature.runs === "asked").map((feature) => feature.id)));
    }, (failure) => setError(reason(failure)));
  }, []);
  const shown = (features ?? []).filter((feature) => all || feature.proposed || feature.runs === "itself");
  const modelOf = (feature: Feature) => feature.uses[0]?.model?.model ?? feature.uses[0]?.proposal?.model;
  const toggle = (id: string) => setTicked((before) => { const next = new Set(before); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  async function confirm() {
    setBusy(true);
    try { await callCapability("models.setup.confirm", { features: [...ticked] }); done(); } catch (failure) { setError(reason(failure)); setBusy(false); }
  }
  return <section className="setup-step">
    <h1>{t("models.setup.features.title")}</h1>
    <p className="setup-lead">{t("models.setup.features.description")}</p>
    {error && <p className="setup-error" role="alert">{error}</p>}
    <ul className="setup-list">
      {shown.map((feature) => <li key={feature.id}>
        <label>
          <input type="checkbox" checked={ticked.has(feature.id)} onChange={() => toggle(feature.id)}/>
          <span>{pickLocalized(feature.name, fieldOf(feature, "name"), locale, `models.feature.${feature.id}.name`)}</span>
        </label>
        <small>{pickLocalized(feature.description, fieldOf(feature, "description"), locale, `models.feature.${feature.id}.description`)}</small>
        <small>{modelOf(feature)
          ? (feature.uses[0]?.proposalFollowsRole && feature.uses[0]?.role
            ? t("models.setup.features.followsRole", { role: t(`models.roles.${feature.uses[0].role}`), model: modelOf(feature)! })
            : t("models.setup.features.model", { model: modelOf(feature)! }))
          : t("models.setup.features.noModel")}</small>
        {feature.runs === "itself" && <small>{t("models.setup.features.itself", { sends: feature.sends.join(", ") })}</small>}
      </li>)}
    </ul>
    {features && features.length > shown.length && <button type="button" className="setup-text" onClick={() => setAll(true)}>{t("models.setup.features.all")}</button>}
    <div className="setup-actions">
      <Later later={later}/>
      <button type="button" className="primary" disabled={busy || !features} onClick={() => void confirm()}>{t("models.setup.features.confirm", { count: ticked.size })}</button>
    </div>
  </section>;
}
