import { useCallback, useEffect, useMemo, useState } from "react";
import { refreshSession, useSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { getLocale, pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { Typed, type SetupStepProps } from "@open-workspace/client-core/setup";
import type { EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { administers } from "@open-workspace/core/organization";
import { setupCapabilities } from "@open-workspace/core/setup";
import { PERSONAL_SKILLS_SETTING } from "@open-workspace/core/skills";
import "./models.css";

/*
 * The set-up's models steps (FR1; modules/models/DESIGN.md, "The set-up's models"): a model that works, kept once it
 * answered, with its answer as the agent's first words and High / Medium / Low tier confirmation (SET-011, SUT-03);
 * a speech-to-text model (picking an existing one or connecting a dedicated speech provider in place with a live
 * transcription probe); and organization AI features grouped by On-demand vs Automatic background alongside merged
 * organization AI safety boundaries (SET-013, SUT-06). Each calls the same capabilities a program calls; keys are
 * forgotten immediately after sending.
 */

interface Preset { id: string; name: string; address?: string; key: "required" | "optional"; description: string }
interface Ref { connection: string; model: string }
interface Model { connection: string; connectionName: string; model: string; name: string; capabilities: string[]; enabled: boolean }
interface Connected { connection: { id: string; name: string; preset: string; models?: number }; greeting: string; proposal: { main: Ref; fast?: Ref; vision?: Ref; speech?: Ref } }
interface SpeechConnected {
  connection: { id: string; name: string; preset: string; models: number };
  model: Ref;
  probe: { ok: boolean; latencyMs: number; transcript?: string };
}
interface FeatureUse {
  id?: string; label?: string; kind?: string; role?: string; needs?: string[]; enabled?: boolean;
  proposalFollowsRole?: boolean; model?: Ref; proposal?: Ref;
}
interface Feature {
  id: string; name: string; description: string; translations?: Record<string, { name?: string; description?: string }>;
  sends: string[]; runs: "asked" | "itself"; proposed: boolean; enabled: boolean; withheld: boolean;
  uses: FeatureUse[];
}
interface RoleSummary { role: string; model?: Ref }
interface OrgSetting { key: string; options?: string[]; effective: EffectiveSetting; own?: StoredSettingState }

export type ReasoningEffortLevel = "off" | "low" | "medium" | "high";
export const REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = ["off", "low", "medium", "high"];

const SPEECH_PRESET_IDS = new Set(["openai", "openrouter", "qwen", "openai-compatible", "self-hosted"]);
const AUTONOMY_KEY = ["copilot", "agentAutonomy"].join(".");
const PROACTIVE_KEY = ["copilot", "agentProactive"].join(".");
const BOUNDARY_KEYS = [AUTONOMY_KEY, PROACTIVE_KEY, PERSONAL_SKILLS_SETTING] as const;

const key = (ref?: Ref) => ref ? `${ref.connection}/${ref.model}` : "";
const refOf = (value: string): Ref | undefined => {
  const at = value.indexOf("/");
  return at > 0 ? { connection: value.slice(0, at), model: value.slice(at + 1) } : undefined;
};
const reason = (failure: unknown) => failure instanceof CapabilityRefusal ? failure.message : failure instanceof Error ? failure.message : String(failure);

/** Whether a preset and model support adjustable reasoning effort (matches server `supportsReasoningEffort`). */
export function modelSupportsReasoningEffort(preset: string, modelId: string, capabilities: readonly string[] = []): boolean {
  if (capabilities.length > 0 && !capabilities.includes("chat")) return false;
  const id = (modelId.split("/").at(-1) ?? modelId).trim();
  if (!id || /^deepseek/i.test(id)) return false;
  if (preset === "openai") return /^(o[1-9]|gpt-5)/i.test(id);
  if (preset === "anthropic") return /^claude-(3[.-]7|sonnet-4|opus-4|[4-9])/i.test(id);
  if (preset === "google") return /^gemini-(2\.5|[3-9])/i.test(id);
  return false;
}

const isFeatureReady = (feature: Feature) =>
  !feature.withheld && feature.uses.filter((use) => use.enabled !== false).every((use) => Boolean(use.model ?? use.proposal));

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
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffortLevel>("medium");
  useEffect(() => {
    void callCapability<Preset[]>("models.preset.list").then((list) => { setPresets(list); setPreset((chosen) => chosen || list[0]?.id || ""); }, (failure) => setError(reason(failure)));
  }, []);
  const chosen = presets.find((entry) => entry.id === preset);
  const selectedMainModel = models.find((entry) => key(entry) === main);
  const showEffort = Boolean(
    connected && selectedMainModel && modelSupportsReasoningEffort(connected.connection.preset, selectedMainModel.model, selectedMainModel.capabilities),
  );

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
      setReasoningEffort("medium");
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
      await callCapability(setupCapabilities.main.id, {
        main: refOf(main),
        ...(refOf(fast) ? { fast: refOf(fast) } : {}),
        ...(showEffort ? { reasoningEffort } : {}),
      });
      done();
    } catch (failure) {
      setError(reason(failure));
      setBusy(false);
    }
  }

  return <section className="setup-step">
    <p className="md-scope-badge">{t("models.setup.scope.deployment")}</p>
    <h1>{t("models.setup.connection.title")}</h1>
    <p className="setup-lead">{t("models.setup.connection.description")}</p>
    {!connected && <p className="md-optional-callout">{t("models.setup.connection.optionalNote")}</p>}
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
      <p className="setup-note">{t("models.setup.mediumTierHint")}</p>
      {showEffort && <>
        <label className="setup-field"><span>{t("models.setup.reasoningEffort")}</span>
          <select value={reasoningEffort} onChange={(event) => setReasoningEffort(event.target.value as ReasoningEffortLevel)}>
            {REASONING_EFFORT_LEVELS.map((level) => <option key={level} value={level}>{t(`models.reasoningEffort.${level}`)}</option>)}
          </select>
        </label>
        <p className="setup-note">{t("models.setup.reasoningEffortHint")}</p>
      </>}
      <details className="setup-fold">
        <summary>{t("models.setup.more")}</summary>
        <ul className="md-tier-list">
          <li><strong>{t("models.setup.tierHighLabel")}</strong><span>{t("models.setup.tierHighDesc")}</span></li>
          <li><strong>{t("models.setup.tierMediumLabel")}</strong><span>{t("models.setup.tierMediumDesc")}</span></li>
          <li><strong>{t("models.setup.tierLowLabel")}</strong><span>{t("models.setup.tierLowDesc")}</span></li>
        </ul>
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

/** Speech-to-text model (models.speech): select from existing connections or connect a dedicated speech provider in place. */
export function Speech({ done, later }: SetupStepProps) {
  const t = useT();
  const [models, setModels] = useState<Model[]>();
  const [speechPresets, setSpeechPresets] = useState<Preset[]>([]);
  const [chosen, setChosen] = useState("");
  const [dedicated, setDedicated] = useState(false);
  const [preset, setPreset] = useState("");
  const [address, setAddress] = useState("");
  const [secret, setSecret] = useState("");
  const [modelId, setModelId] = useState("");
  const [verified, setVerified] = useState<SpeechConnected>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void Promise.all([
      callCapability<Model[]>("models.model.list"),
      callCapability<Preset[]>("models.preset.list"),
    ]).then(([list, allPresets]) => {
      const hearing = list.filter((entry) => entry.enabled && entry.capabilities.includes("transcription"));
      const compatible = allPresets.filter((entry) => SPEECH_PRESET_IDS.has(entry.id));
      setModels(hearing);
      setChosen(hearing[0] ? key(hearing[0]) : "");
      setSpeechPresets(compatible);
      setPreset((current) => current || compatible[0]?.id || "");
    }, (failure) => setError(reason(failure)));
  }, []);

  const hasExisting = Boolean(models && models.length > 0);
  const showDedicatedForm = Boolean(models !== undefined && (!hasExisting || dedicated));
  const selectedPreset = speechPresets.find((entry) => entry.id === preset);

  async function confirmExisting() {
    setBusy(true);
    setError("");
    try {
      await callCapability(setupCapabilities.speech.id, { model: refOf(chosen) });
      done();
    } catch (failure) {
      setError(reason(failure));
      setBusy(false);
    }
  }

  async function connectDedicatedSpeech() {
    setBusy(true);
    setError("");
    try {
      const result = await callCapability<SpeechConnected>(setupCapabilities.connectSpeech.id, {
        preset,
        language: getLocale(),
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(secret.trim() ? { key: secret.trim() } : {}),
        ...(modelId.trim() ? { model: modelId.trim() } : {}),
      });
      setSecret("");
      setVerified(result);
      void refreshSession();
    } catch (failure) {
      setError(reason(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="setup-step">
    <p className="md-scope-badge">{t("models.setup.scope.deployment")}</p>
    <h1>{t("models.setup.speech.title")}</h1>
    <p className="setup-lead">{t("models.setup.speech.description")}</p>
    {error && <p className="setup-error" role="alert">{error}</p>}
    {verified ? <>
      <div className="md-speech-verified" role="status">
        <strong>{t("models.setup.speech.verifiedTitle")}</strong>
        <p>{t("models.setup.speech.verifiedDetail", {
          model: verified.model.model,
          connection: verified.connection.name,
          ms: verified.probe.latencyMs,
        })}</p>
      </div>
      <div className="setup-actions">
        <button type="button" className="primary" onClick={done}>{t("models.setup.speech.continue")}</button>
      </div>
    </> : showDedicatedForm ? <form className="setup-step-form" noValidate onSubmit={(event) => { event.preventDefault(); void connectDedicatedSpeech(); }}>
      {!hasExisting && <p className="setup-note">{t("models.setup.speech.none")}</p>}
      {hasExisting && <button type="button" className="setup-text" onClick={() => { setDedicated(false); setError(""); }}>{t("models.setup.speech.useExisting")}</button>}
      <label className="setup-field"><span>{t("models.setup.speech.provider")}</span>
        <select value={preset} onChange={(event) => {
          setPreset(event.target.value);
          setAddress("");
          setSecret("");
          setModelId("");
          setError("");
        }}>
          {speechPresets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </label>
      {selectedPreset && <p className="setup-note">{selectedPreset.description}</p>}
      {selectedPreset && !selectedPreset.address && <label className="sign-in-field"><span>{t("models.setup.address")}</span>
        <input type="url" value={address} spellCheck={false} placeholder={t("models.setup.addressExample")} onChange={(event) => setAddress(event.target.value)}/>
      </label>}
      {selectedPreset && <label className="sign-in-field"><span>{selectedPreset.key === "required" ? t("models.setup.key") : t("models.setup.keyOptional")}</span>
        <input type="password" value={secret} autoComplete="off" spellCheck={false} onChange={(event) => setSecret(event.target.value)}/>
        <small>{t("models.setup.keyHint")}</small>
      </label>}
      {selectedPreset && <label className="sign-in-field"><span>{t("models.setup.speech.modelId")}</span>
        <input type="text" value={modelId} spellCheck={false} placeholder={t("models.setup.speech.modelIdPlaceholder")} onChange={(event) => setModelId(event.target.value)}/>
        <small>{t("models.setup.speech.modelIdHint")}</small>
      </label>}
      {busy && <p className="setup-note" role="status">{t("models.setup.speech.probing")}</p>}
      <div className="setup-actions">
        <Later later={later}/>
        <button
          type="submit"
          className="primary"
          disabled={busy || !selectedPreset || (!selectedPreset.address && !address.trim()) || (selectedPreset.key === "required" && !secret.trim())}
        >
          {busy ? t("models.setup.speech.testing") : t("models.setup.speech.testAndConnect")}
        </button>
      </div>
    </form> : <>
      {hasExisting && models && <>
        <label className="setup-field"><span>{t("models.setup.speech.model")}</span>
          <select value={chosen} onChange={(event) => setChosen(event.target.value)}>
            {models.map((entry) => <option key={key(entry)} value={key(entry)}>{`${entry.name} · ${entry.connectionName}`}</option>)}
          </select>
        </label>
        <button type="button" className="setup-text" onClick={() => { setDedicated(true); setError(""); }}>{t("models.setup.speech.connectDedicated")}</button>
      </>}
      <div className="setup-actions">
        <Later later={later}/>
        <button type="button" className="primary" disabled={busy || !refOf(chosen)} onClick={() => void confirmExisting()}>{t("models.setup.speech.confirm")}</button>
      </div>
    </>}
  </section>;
}

/** Parses a draft string value for one of the three organization AI safety boundary settings. */
function parseBoundaryValue(settingKey: string, value: string): unknown {
  if (value === "") return undefined;
  if (settingKey === PROACTIVE_KEY || settingKey === PERSONAL_SKILLS_SETTING) return value === "true";
  return value;
}

/** Maps a boundary setting key to its message key prefix under `models.setup.boundaries.*`. */
function boundaryKindOf(settingKey: string): "autonomy" | "proactive" | "personalSkills" {
  if (settingKey === AUTONOMY_KEY) return "autonomy";
  if (settingKey === PROACTIVE_KEY) return "proactive";
  return "personalSkills";
}

/** Organization AI features & safety boundaries (models.features): only ready, ticked features are turned on. */
export function Features({ done, later }: SetupStepProps) {
  const t = useT();
  const locale = useLocale();
  const principal = useSession()?.principal;
  const workspace = principal?.workspace;
  const isOrgAdmin = Boolean(administers(workspace?.role) || principal?.scopes.includes("admin"));

  const fieldOf = (feature: Feature, field: "name" | "description") => {
    if (!feature.translations) return undefined;
    const map: Record<string, string> = {};
    for (const [tag, entry] of Object.entries(feature.translations)) if (entry[field] !== undefined) map[tag] = entry[field]!;
    return map;
  };

  const [features, setFeatures] = useState<Feature[]>();
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [boundaries, setBoundaries] = useState<OrgSetting[]>([]);
  const [boundaryDrafts, setBoundaryDrafts] = useState<Record<string, string>>({});
  const [boundaryPreviews, setBoundaryPreviews] = useState<Record<string, EffectiveSetting>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadBoundaries = useCallback(async () => {
    if (!isOrgAdmin || !workspace) return;
    const all = await callCapability<OrgSetting[]>("admin.setting.list", { scope: "organization" }).catch(() => [] as OrgSetting[]);
    const matched = BOUNDARY_KEYS
      .map((settingKey) => all.find((entry) => entry.key === settingKey))
      .filter((entry): entry is OrgSetting => Boolean(entry));
    setBoundaries(matched);
    setBoundaryDrafts(Object.fromEntries(matched.map((entry) => [entry.key, entry.own?.value === undefined ? "" : String(entry.own.value)])));
    setBoundaryPreviews({});
  }, [isOrgAdmin, workspace]);

  useEffect(() => {
    void Promise.all([
      callCapability<{ features: Feature[] }>("models.feature.list"),
      callCapability<{ roles: RoleSummary[] }>("models.role.list").catch(() => ({ roles: [] as RoleSummary[] })),
    ]).then(([{ features: list }, roleList]) => {
      const offered = list.filter((feature) => !feature.withheld && !feature.enabled);
      setFeatures(offered);
      setRoles(roleList.roles);
      // Only pre-tick ready, module-proposed on-demand features; never background or unavailable features.
      setTicked(new Set(offered.filter((feature) => isFeatureReady(feature) && feature.proposed && feature.runs === "asked").map((feature) => feature.id)));
    }, (failure) => setError(reason(failure)));
  }, []);

  useEffect(() => {
    void loadBoundaries();
  }, [loadBoundaries]);

  const rolesByKind = useMemo(() => new Map(roles.map((entry) => [entry.role, entry])), [roles]);
  const readyOnDemand = useMemo(() => (features ?? []).filter((feature) => isFeatureReady(feature) && feature.runs === "asked"), [features]);
  const readyBackground = useMemo(() => (features ?? []).filter((feature) => isFeatureReady(feature) && feature.runs === "itself"), [features]);
  const readyTotal = readyOnDemand.length + readyBackground.length;
  const unavailable = useMemo(() => (features ?? []).filter((feature) => !isFeatureReady(feature)), [features]);

  const modelOf = (feature: Feature) => {
    const first = feature.uses.find((use) => use.enabled !== false && (use.model ?? use.proposal));
    return first?.model?.model ?? first?.proposal?.model;
  };
  const sendsText = (feature: Feature) => feature.sends.map((item) => t(`models.features.send.${item}`)).join(", ");
  const toggle = (id: string) => setTicked((before) => {
    const next = new Set(before);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const selectGroup = (items: Feature[]) => setTicked((before) => {
    const next = new Set(before);
    for (const item of items) next.add(item.id);
    return next;
  });
  const clearGroup = (items: Feature[]) => setTicked((before) => {
    const next = new Set(before);
    for (const item of items) next.delete(item.id);
    return next;
  });

  function missingNote(feature: Feature): string {
    const missingUses = feature.uses.filter((use) => use.enabled !== false && !(use.model ?? use.proposal));
    if (!missingUses.length) return t("models.setup.features.noModel");
    const notes: string[] = [];
    for (const use of missingUses) {
      const roleKind = use.role ?? use.kind ?? "chat";
      const roleName = t(`models.roles.${roleKind}`);
      const bound = rolesByKind.get(roleKind);
      const note = bound?.model && use.needs && use.needs.length > 0
        ? t("models.setup.features.missingCapabilities", {
          role: roleName,
          model: bound.model.model,
          needs: use.needs.map((need) => t(`models.capability.${need}`)).join(", "),
        })
        : t("models.setup.features.missingRole", { role: roleName });
      if (!notes.includes(note)) notes.push(note);
    }
    return notes.join(" · ");
  }

  async function changeBoundaryDraft(setting: OrgSetting, nextValue: string) {
    setBoundaryDrafts((current) => ({ ...current, [setting.key]: nextValue }));
    setError("");
    const saved = setting.own?.value === undefined ? "" : String(setting.own.value);
    if (nextValue === saved || !workspace || !setting.own) {
      setBoundaryPreviews((current) => {
        const copy = { ...current };
        delete copy[setting.key];
        return copy;
      });
      return;
    }
    try {
      const preview = await callCapability<EffectiveSetting>("admin.setting.preview", {
        key: setting.key,
        value: parseBoundaryValue(setting.key, nextValue),
        expectedVersion: setting.own.version,
        expectedWorkspace: workspace.id,
      });
      setBoundaryPreviews((current) => ({ ...current, [setting.key]: preview }));
    } catch (failure) {
      setError(reason(failure));
    }
  }

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      // Save any modified organization AI safety boundaries smoothly before enabling ticked features.
      if (isOrgAdmin && workspace) {
        for (const setting of boundaries) {
          const saved = setting.own?.value === undefined ? "" : String(setting.own.value);
          const draft = boundaryDrafts[setting.key] ?? saved;
          if (draft === saved || !setting.own) continue;
          const lockedByHigher = Boolean(setting.effective.locked && setting.effective.locked.by !== "organization");
          if (lockedByHigher) continue;
          await callCapability("admin.setting.change", {
            key: setting.key,
            value: parseBoundaryValue(setting.key, draft),
            expectedVersion: setting.own.version,
            expectedWorkspace: workspace.id,
          });
        }
      }
      await callCapability("models.setup.confirm", { features: [...ticked] });
      done();
    } catch (failure) {
      setError(reason(failure));
      await loadBoundaries().catch(() => undefined);
      setBusy(false);
    }
  }

  const renderFeatureItem = (feature: Feature) => {
    const model = modelOf(feature);
    const first = feature.uses.find((use) => use.enabled !== false && (use.model ?? use.proposal)) ?? feature.uses[0];
    return <li key={feature.id}>
      <label>
        <input type="checkbox" checked={ticked.has(feature.id)} onChange={() => toggle(feature.id)}/>
        <span>{pickLocalized(feature.name, fieldOf(feature, "name"), locale, `models.feature.${feature.id}.name`)}</span>
      </label>
      <small>{pickLocalized(feature.description, fieldOf(feature, "description"), locale, `models.feature.${feature.id}.description`)}</small>
      <small>{model
        ? (first?.proposalFollowsRole && first.role
          ? t("models.setup.features.followsRole", { role: t(`models.roles.${first.role}`), model })
          : t("models.setup.features.model", { model }))
        : t("models.setup.features.noModel")}</small>
      {feature.runs === "itself"
        ? <small>{t("models.setup.features.itself", { sends: sendsText(feature) })}</small>
        : feature.sends.length > 0 && <small>{t("models.features.sends", { what: sendsText(feature) })}</small>}
    </li>;
  };

  return <section className="setup-step">
    <p className="md-scope-badge">{t("models.setup.scope.organization")}</p>
    <h1>{t("models.setup.features.title")}</h1>
    <p className="setup-lead">{t("models.setup.features.description")}</p>
    {error && <p className="setup-error" role="alert">{error}</p>}

    {features && readyTotal > 0 && <div className="md-batch-bar">
      <div className="md-batch-actions">
        <button
          type="button"
          className="md-batch-button"
          onClick={() => setTicked(new Set(readyOnDemand.filter((feature) => feature.proposed).map((feature) => feature.id)))}
        >
          {t("models.setup.features.batchRecommended")}
        </button>
        <button
          type="button"
          className="md-batch-button"
          onClick={() => setTicked(new Set(readyOnDemand.map((feature) => feature.id)))}
        >
          {t("models.setup.features.batchAllOnDemand")}
        </button>
        <button
          type="button"
          className="md-batch-button"
          onClick={() => setTicked(new Set())}
        >
          {t("models.setup.features.batchClearAll")}
        </button>
      </div>
      <span className="md-batch-count">{t("models.setup.features.selectedCount", { selected: ticked.size, ready: readyTotal })}</span>
    </div>}

    {features && readyTotal === 0 && <p className="setup-note">{t("models.setup.features.noneReady")}</p>}

    {readyOnDemand.length > 0 && <section className="md-feature-group" aria-labelledby="md-setup-ondemand">
      <div className="md-feature-group-head">
        <div>
          <h2 id="md-setup-ondemand">{t("models.setup.features.groupOnDemand")}</h2>
          <p className="setup-note">{t("models.setup.features.groupOnDemandHint")}</p>
        </div>
        <div className="md-feature-group-actions">
          <button type="button" className="setup-text" aria-label={t("models.setup.features.selectAllGroup", { group: t("models.setup.features.groupOnDemand") })} onClick={() => selectGroup(readyOnDemand)}>{t("models.setup.features.selectAll")}</button>
          <button type="button" className="setup-text" aria-label={t("models.setup.features.clearGroup", { group: t("models.setup.features.groupOnDemand") })} onClick={() => clearGroup(readyOnDemand)}>{t("models.setup.features.clear")}</button>
        </div>
      </div>
      <ul className="setup-list">{readyOnDemand.map(renderFeatureItem)}</ul>
    </section>}

    {readyBackground.length > 0 && <section className="md-feature-group" aria-labelledby="md-setup-background">
      <div className="md-feature-group-head">
        <div>
          <h2 id="md-setup-background">{t("models.setup.features.groupBackground")}</h2>
          <p className="setup-note">{t("models.setup.features.groupBackgroundHint")}</p>
        </div>
        <div className="md-feature-group-actions">
          <button type="button" className="setup-text" aria-label={t("models.setup.features.selectAllGroup", { group: t("models.setup.features.groupBackground") })} onClick={() => selectGroup(readyBackground)}>{t("models.setup.features.selectAll")}</button>
          <button type="button" className="setup-text" aria-label={t("models.setup.features.clearGroup", { group: t("models.setup.features.groupBackground") })} onClick={() => clearGroup(readyBackground)}>{t("models.setup.features.clear")}</button>
        </div>
      </div>
      <ul className="setup-list">{readyBackground.map(renderFeatureItem)}</ul>
    </section>}

    {unavailable.length > 0 && <details className="setup-fold">
      <summary>{t("models.setup.features.unavailableSummary", { count: unavailable.length })}</summary>
      <ul className="setup-list md-unavailable-list">
        {unavailable.map((feature) => <li key={feature.id}>
          <label>
            <input type="checkbox" checked={false} disabled/>
            <span>{pickLocalized(feature.name, fieldOf(feature, "name"), locale, `models.feature.${feature.id}.name`)}</span>
          </label>
          <small>{pickLocalized(feature.description, fieldOf(feature, "description"), locale, `models.feature.${feature.id}.description`)}</small>
          <small>{missingNote(feature)}</small>
        </li>)}
      </ul>
    </details>}

    {isOrgAdmin && boundaries.length > 0 && <section className="md-boundaries" aria-labelledby="md-setup-boundaries">
      <h2 id="md-setup-boundaries">{t("models.setup.boundaries.title")}</h2>
      <p className="setup-note">{t("models.setup.boundaries.note")}</p>
      {boundaries.map((setting) => {
        const kind = boundaryKindOf(setting.key);
        const options = setting.options ?? ["true", "false"];
        const lockedByHigher = Boolean(setting.effective.locked && setting.effective.locked.by !== "organization");
        const valueLabel = (raw: unknown) => t(`models.setup.boundaries.${kind}.${String(raw)}`);
        const preview = boundaryPreviews[setting.key];
        const draft = boundaryDrafts[setting.key] ?? "";
        return <div key={setting.key} className="md-boundary-item">
          <label className="setup-field">
            <span>{t(`models.setup.boundaries.${kind}.label`)}</span>
            <select
              value={draft}
              disabled={busy || !setting.own || lockedByHigher}
              onChange={(event) => void changeBoundaryDraft(setting, event.target.value)}
            >
              <option value="">{t("models.setup.boundaries.inherit")}</option>
              {options.map((option) => <option key={option} value={option}>{valueLabel(option)}</option>)}
            </select>
          </label>
          {preview
            ? <p className="setup-note" role="status">{t("models.setup.boundaries.previewEffect", { value: valueLabel(preview.value) })}</p>
            : <p className="setup-note">{t("models.setup.boundaries.currentEffect", { value: valueLabel(setting.effective.value) })}</p>}
          {setting.effective.locked && <p className="setup-note">{t("models.setup.boundaries.locked", { reason: setting.effective.locked.reason })}</p>}
        </div>;
      })}
    </section>}

    <div className="setup-actions">
      <Later later={later}/>
      <button type="button" className="primary" disabled={busy || !features} onClick={() => void confirm()}>{t("models.setup.features.confirm", { count: ticked.size })}</button>
    </div>
  </section>;
}
