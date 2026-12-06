import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { CapabilityRefusal, callCapability as capability } from "@open-workspace/client-core/capabilities";
import { pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Pencil, Plus, RotateCw, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { administers } from "@open-workspace/core/organization";
import LearningDataTab from "./LearningData";
import "./models.css";

/*
 * Admin › Apps › AI models (docs/design/models.md, section 6), where Google's Admin console keeps its generative AI
 * settings, under Apps. Connections, Models, Features (with the quick set-up), Policies and Usage are tabs of one page.
 * Every action calls the models module's capabilities, or Admin's for a setting of the policy, which decide what the
 * reader may do
 * whatever the page shows: the deployment's administrators connect providers and set the defaults, an organization's
 * turn on each AI feature with the models of its uses (decision 0054); a default by kind is only what is proposed.
 * A key is typed once and only ever said to be set or not.
 */

interface Preset { private?: boolean; id: string; name: string; address?: string; key: "required" | "optional"; description: string }
interface Limits { concurrency: number; requestsPerMinute?: number; timeoutMs: number }
interface Connection {
  id: string; name: string; preset: string; address?: string; keySet: boolean; region?: string; private: boolean; limits: Limits; enabled: boolean;
  health?: { at: number; ok: boolean; message?: string; models?: number }; version: number; models: number;
}
interface Ref { connection: string; model: string }
interface Model extends Ref {
  connectionName: string; name: string; capabilities: string[]; corrected: boolean; contextLength?: number; price?: { input: number; output: number };
  enabled: boolean; private: boolean; restingUntil?: number;
}
interface Use {
  id: string; module: string; kind: string; needs: string[]; label: string; description: string; enabled: boolean; model?: Ref; fallbacks: Ref[];
  version: number; availability: { state: string; reason?: string }; serving: Ref[];
}
interface FeatureUse {
  id: string; label: string; description: string; kind: string; needs: string[]; enabled: boolean; model?: Ref; fallbacks: Ref[]; version: number; proposal?: Ref;
  availability: { state: string; reason?: string };
}
interface Feature {
  id: string; module: string; name: string; description: string; translations?: Record<string, { name?: string; description?: string }>;
  sends: string[]; runs: "asked" | "itself"; proposed: boolean; enabled: boolean; version: number;
  new: boolean; withheld: boolean; availability: { state: string; reason?: string }; calls: number; uses: FeatureUse[];
}
interface Usage {
  id: string; at: number; actor: { id: string; name: string }; module: string; use: string; connection: string; connectionName?: string; model: string;
  inputTokens?: number; outputTokens?: number; costMicros?: number; durationMs: number; outcome: string; detail?: string; attempt: number;
  meter: Meter; place?: { type: string; id: string }; app?: { id: string; name: string };
}
/** Whose cost a call is (AGP-073, AGH-031), as models.usage.list and models.policy.get name the lines. */
const meters = ["conversation", "onItsOwn", "meetingHost", "spaceAgent", "organizationAgent", "service"] as const;
type Meter = (typeof meters)[number];

const tabs = ["connections", "models", "features", "policies", "usage", "learning"] as const;
type Tab = (typeof tabs)[number];
const capabilities = ["chat", "tools", "structured-output", "images-in", "reasoning", "embedding", "transcription", "speech", "translation", "image"];
const kindNeeds: Record<string, string[]> = { chat: ["chat"], fast: ["chat"], vision: ["chat", "images-in"], embedding: ["embedding"], speech: ["speech"], transcription: ["transcription"], translation: ["translation"], image: ["image"] };
const same = (left?: Ref, right?: Ref) => Boolean(left && right && left.connection === right.connection && left.model === right.model);
const keyOf = (ref: Ref) => `${ref.connection}/${ref.model}`;
const refOf = (key: string): Ref | null => { const at = key.indexOf("/"); return at < 0 ? null : { connection: key.slice(0, at), model: key.slice(at + 1) }; };

/** What the reader may do: the deployment's administrators everything, an organization's its uses. */
function useReader() {
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  return { deployment, administers: deployment || administers(principal?.workspace?.role) };
}

/** A refusal in the reader's words: the server's reason, which says what to do. */
function useRefusal() {
  const t = useT();
  return (error: unknown) => error instanceof CapabilityRefusal && error.code === "internal" ? t("models.noServer") : errorText(error);
}

/** A capability's answer, read when the tab opens and again on `reload`. */
function useAnswer<T>(id: string, input: object = {}) {
  const refusal = useRefusal();
  const [answer, setAnswer] = useState<T>();
  const [failure, setFailure] = useState("");
  const key = JSON.stringify(input);
  const pass = useRef(0);
  const reload = useCallback(() => {
    const version = ++pass.current;
    capability<T>(id, JSON.parse(key) as object)
      .then((value) => { if (pass.current === version) { setAnswer(value); setFailure(""); } })
      .catch((error: unknown) => { if (pass.current === version) setFailure(refusal(error)); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key]);
  useEffect(reload, [reload]);
  return { answer, failure, reload };
}

function Failure({ text }: { text: string }) {
  return text ? <p className="ad-error" role="alert">{text}</p> : null;
}

/** A dialog with a form: a title, the fields, and Cancel beside the button that does it. It stays open with the reason when refused. */
function FormDialog({ title, action, onClose, onSubmit, onReload, disabled, children }: {
  title: string; action: string; onClose: () => void; onSubmit: () => Promise<unknown>; onReload?: () => void; disabled?: boolean; children: ReactNode;
}) {
  const t = useT();
  const refusal = useRefusal();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [stale, setStale] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || stale) return;
    setBusy(true);
    try { await onSubmit(); onClose(); } catch (error) {
      setFailure(refusal(error));
      setStale(Boolean(onReload && error instanceof CapabilityRefusal && (error.code === "conflict" || error.code === "not_found")));
      setBusy(false);
    }
  };
  return <Modal className="file-dialog md-dialog" labelledBy="md-dialog-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <h2 id="md-dialog-title">{title}</h2>
      {children}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("models.cancel")}</button>
        {stale ? <button type="button" className="text-button" onClick={onReload}>{t("models.connections.reload")}</button>
          : <button className="text-button" disabled={busy || disabled}>{action}</button>}
      </div>
    </form>
  </Modal>;
}

export default function AiModels({ route }: AdminPageProps) {
  const t = useT();
  const reader = useReader();
  const [first, second] = route.split("/");
  // The Uses tab became Features (decision 0054): an address kept from before opens Features.
  const tab: Tab = first === "uses" ? "features" : (tabs as readonly string[]).includes(first) ? first as Tab : "connections";
  const setUp = tab === "features" && second === "setup";
  const openSetUp = (open: boolean) => { location.hash = `#/admin/p/models.ai/features${open ? "/setup" : ""}`; };
  return <>
    <h1>{t("models.title")}</h1>
    <p className="ad-lead">{t("models.lead")}</p>
    <div className="md-tabs" role="tablist" aria-label={t("models.title")}>
      {tabs.map((each) => <a key={each} role="tab" aria-selected={tab === each} className="md-tab" href={`#/admin/p/models.ai/${each}`}>{t(`models.tab.${each}`)}</a>)}
    </div>
    {reader.administers && <NewFeatures/>}
    {!reader.administers && <p className="ad-message">{t("models.notAdministrator")}</p>}
    {reader.administers && tab === "connections" && <ConnectionsTab deployment={reader.deployment}/>}
    {reader.administers && tab === "models" && <ModelsTab deployment={reader.deployment}/>}
    {reader.administers && tab === "features" && <FeaturesTab deployment={reader.deployment} setUp={setUp} onSetUp={openSetUp}/>}
    {reader.administers && tab === "policies" && <PoliciesTab/>}
    {reader.administers && tab === "usage" && <UsageTab/>}
    {reader.administers && tab === "learning" && <LearningDataTab/>}
  </>;
}

function ConnectionsTab({ deployment }: { deployment: boolean }) {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const connections = useAnswer<Connection[]>("models.connection.list");
  const presets = useAnswer<Preset[]>("models.preset.list");
  const [adding, setAdding] = useState(false);
  const [editingId, setEditing] = useState<string>();
  const editing = connections.answer?.find(({ id }) => id === editingId);
  const [removing, setRemoving] = useState<Connection>();
  const [testing, setTesting] = useState<string>();
  const [failure, setFailure] = useState("");
  const presetName = (id: string) => presets.answer?.find((preset) => preset.id === id)?.name ?? id;
  const when = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);
  async function test(connection: Connection) {
    setTesting(connection.id);
    setFailure("");
    try { await capability("models.connection.test", { id: connection.id }); } catch (error) { setFailure(refusal(error)); }
    setTesting(undefined);
    connections.reload();
  }
  return <section aria-labelledby="md-connections">
    <div className="md-heading">
      <p id="md-connections" className="ad-message">{t("models.connections.lead")}</p>
      <button type="button" className="ad-button primary md-icon-button" disabled={!deployment} title={deployment ? undefined : t("models.deploymentOnly")}
        onClick={() => setAdding(true)}><Plus size={18}/>{t("models.connections.add")}</button>
    </div>
    <Failure text={connections.failure || presets.failure || failure}/>
    {connections.answer?.some((connection) => connection.health?.ok) && <div className="md-notice md-offer">
      <p>{t("models.setup.offer")}</p>
      <a className="ad-button primary" href="#/admin/p/models.ai/features/setup">{t("models.setup.open")}</a>
    </div>}
    {!connections.answer && !connections.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {connections.answer && (connections.answer.length === 0
      ? <p className="ad-message">{t("models.connections.none")}</p>
      : <table className="ad-table md-table" aria-label={t("models.tab.connections")}>
        <thead><tr>
          <th>{t("models.name")}</th><th>{t("models.connections.kind")}</th><th>{t("models.connections.region")}</th><th>{t("models.connections.data")}</th>
          <th>{t("models.connections.key")}</th><th>{t("models.connections.status")}</th><th><span className="ad-hidden">{t("models.actions")}</span></th>
        </tr></thead>
        <tbody>{connections.answer.map((connection) => <tr key={connection.id} className={connection.enabled ? undefined : "md-off"}>
          <td><strong>{connection.name}</strong>{connection.address && <span className="md-sub">{connection.address}</span>}</td>
          <td>{presetName(connection.preset)}</td>
          <td>{connection.region ?? "—"}</td>
          <td>{connection.private ? t("models.connections.stays") : t("models.connections.leaves")}</td>
          <td>{connection.keySet ? t("models.connections.keySet") : t("models.connections.keyNotSet")}</td>
          <td>{!connection.enabled ? <span className="ad-status not_loaded">{t("models.off")}</span>
            : !connection.health ? <span className="ad-status not_loaded">{t("models.connections.untested")}</span>
            : connection.health.ok ? <span className="ad-status" title={when(connection.health.at)}>{t("models.connections.working", { count: connection.health.models ?? connection.models })}</span>
            : <span className="md-problem"><span className="ad-status refused">{t("models.connections.failing")}</span>{connection.health.message}</span>}</td>
          <td className="md-row-actions">
            <button type="button" className="ad-button md-icon-button" disabled={!deployment || testing !== undefined} onClick={() => void test(connection)}
              aria-label={t("models.connections.testName", { name: connection.name })}><RotateCw size={16}/>{testing === connection.id ? t("models.connections.testing") : t("models.connections.test")}</button>
            <button type="button" className="ad-button md-icon" disabled={!deployment} aria-label={t("models.connections.editName", { name: connection.name })}
              title={t("models.edit")} onClick={() => setEditing(connection.id)}><Pencil size={16}/></button>
            <button type="button" className="ad-button md-icon" disabled={!deployment} aria-label={t("models.connections.removeName", { name: connection.name })}
              title={t("models.remove")} onClick={() => setRemoving(connection)}><Trash2 size={16}/></button>
          </td>
        </tr>)}</tbody>
      </table>)}
    {deployment && adding && presets.answer && <AddConnection presets={presets.answer} onClose={() => setAdding(false)} onDone={connections.reload}/>}
    {deployment && editing && <EditConnection key={editing.id + ":" + editing.version} connection={editing} preset={presets.answer?.find((preset) => preset.id === editing.preset)} onClose={() => setEditing(undefined)} onDone={connections.reload}/>}
    {deployment && removing && <FormDialog title={t("models.connections.removeTitle", { name: removing.name })} action={t("models.remove")} onClose={() => setRemoving(undefined)}
      onSubmit={() => capability("models.connection.remove", { id: removing.id }).then(connections.reload)}>
      <p>{t("models.connections.removeLead")}</p>
    </FormDialog>}
  </section>;
}

function AddConnection({ presets, onClose, onDone }: { presets: Preset[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [preset, setPreset] = useState(presets[0]?.id ?? "");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const [region, setRegion] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [own, setOwn] = useState(presets[0]?.private ?? false);
  const chosen = presets.find((each) => each.id === preset);
  const parsedModels = [...new Set(modelsText.split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean))];
  const missing = !chosen || (!chosen.address && !address.trim()) || (chosen.key === "required" && !key.trim());
  const addressHint = chosen?.address ?? (chosen?.id === "self-hosted" ? t("models.connections.selfHostedAddressHint") : t("models.connections.addressHint"));
  return <FormDialog title={t("models.connections.add")} action={t("models.connections.addAction")} disabled={missing} onClose={onClose}
    onSubmit={() => capability("models.connection.create", {
      preset, ...(name.trim() ? { name: name.trim() } : {}), ...(address.trim() ? { address: address.trim() } : {}), ...(key.trim() ? { key: key.trim() } : {}),
      ...(region.trim() ? { region: region.trim() } : {}), private: own, ...(parsedModels.length ? { models: parsedModels } : {}),
    }).then(onDone)}>
    <p>{t("models.connections.addLead")}</p>
    <label className="md-field">{t("models.connections.kind")}
      <select value={preset} onChange={(event) => {
        setPreset(event.target.value);
        setAddress("");
        setKey("");
        setRegion("");
        setModelsText("");
        setOwn(presets.find((entry) => entry.id === event.target.value)?.private ?? false);
      }}>{presets.map((each) => <option key={each.id} value={each.id}>{each.name}</option>)}</select></label>
    {chosen && <p className="md-hint">{chosen.description}</p>}
    <label className="md-field">{t("models.name")}<input value={name} placeholder={chosen?.name} onChange={(event) => setName(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.address")}
      <input type="url" value={address} placeholder={addressHint} required={!chosen?.address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.key")}
      <input type="password" value={key} autoComplete="off" required={chosen?.key === "required"} onChange={(event) => setKey(event.target.value)}/></label>
    <p className="md-hint">{t("models.connections.keyHint")}</p>
    {!chosen?.address && <>
      <label className="md-field">{t("models.connections.models")}
        <input value={modelsText} placeholder={t("models.connections.modelsPlaceholder")} onChange={(event) => setModelsText(event.target.value)}/></label>
      <p className="md-hint">{t("models.connections.modelsHint")}</p>
    </>}
    <label className="md-field">{t("models.connections.region")}<input value={region} onChange={(event) => setRegion(event.target.value)}/></label>
    <label className="md-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("models.connections.private")}</label>
  </FormDialog>;
}

function EditConnection({ connection, preset, onClose, onDone }: { connection: Connection; preset?: Preset; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState(connection.name);
  const [address, setAddress] = useState(connection.address ?? "");
  const [key, setKey] = useState("");
  const [region, setRegion] = useState(connection.region ?? "");
  const [own, setOwn] = useState(connection.private);
  const [enabled, setEnabled] = useState(connection.enabled);
  const [concurrency, setConcurrency] = useState(String(connection.limits.concurrency));
  const [perMinute, setPerMinute] = useState(connection.limits.requestsPerMinute ? String(connection.limits.requestsPerMinute) : "");
  const [seconds, setSeconds] = useState(String(Math.round(connection.limits.timeoutMs / 1000)));
  return <FormDialog title={t("models.connections.editTitle", { name: connection.name })} action={t("models.save")} onClose={onClose} onReload={onDone}
    onSubmit={() => capability("models.connection.update", {
      id: connection.id, expectedVersion: connection.version, name: name.trim() || connection.name, address: address.trim() || null,
      ...(key.trim() ? { key: key.trim() } : {}), region: region.trim() || null, private: own, enabled,
      limits: { concurrency: Number(concurrency) || 1, timeoutMs: (Number(seconds) || 60) * 1000, ...(Number(perMinute) ? { requestsPerMinute: Number(perMinute) } : {}) },
    }).then(onDone)}>
    <label className="md-field">{t("models.name")}<input value={name} onChange={(event) => setName(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.address")}<input type="url" value={address} placeholder={preset?.address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.newKey")}<input type="password" value={key} autoComplete="off" onChange={(event) => setKey(event.target.value)}/></label>
    <p className="md-hint">{connection.keySet ? t("models.connections.keyKept") : t("models.connections.keyNotSet")}</p>
    <label className="md-field">{t("models.connections.region")}<input value={region} onChange={(event) => setRegion(event.target.value)}/></label>
    <div className="md-fields">
      <label className="md-field">{t("models.connections.concurrency")}<input type="number" min={1} max={100} value={concurrency} onChange={(event) => setConcurrency(event.target.value)}/></label>
      <label className="md-field">{t("models.connections.perMinute")}<input type="number" min={1} value={perMinute} onChange={(event) => setPerMinute(event.target.value)}/></label>
      <label className="md-field">{t("models.connections.timeout")}<input type="number" min={1} max={600} value={seconds} onChange={(event) => setSeconds(event.target.value)}/></label>
    </div>
    <label className="md-check"><input type="checkbox" checked={own} onChange={(event) => setOwn(event.target.checked)}/>{t("models.connections.private")}</label>
    <label className="md-check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}/>{t("models.connections.enabled")}</label>
  </FormDialog>;
}

function ModelsTab({ deployment }: { deployment: boolean }) {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const models = useAnswer<Model[]>("models.model.list");
  const [editing, setEditing] = useState<Model>();
  const [failure, setFailure] = useState("");
  const [turning, setTurning] = useState<Record<string, boolean>>({});
  useEffect(() => setTurning({}), [models.answer]);
  const turn = (model: Model, enabled: boolean) => {
    setFailure("");
    setTurning((current) => ({ ...current, [keyOf(model)]: enabled }));
    capability("models.model.update", { connection: model.connection, model: model.model, enabled }).then(models.reload).catch((error: unknown) => setFailure(refusal(error)));
  };
  const time = (at: number) => new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(at);
  return <section>
    <p className="ad-message">{t("models.models.lead")}</p>
    <Failure text={models.failure || failure}/>
    {!models.answer && !models.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {models.answer && (models.answer.length === 0 ? <p className="ad-message">{t("models.models.none")}</p>
      : <table className="ad-table md-table" aria-label={t("models.tab.models")}>
        <thead><tr><th>{t("models.models.model")}</th><th>{t("models.models.connection")}</th><th>{t("models.models.can")}</th><th>{t("models.models.price")}</th>
          <th>{t("models.connections.data")}</th><th>{t("models.models.on")}</th><th><span className="ad-hidden">{t("models.actions")}</span></th></tr></thead>
        <tbody>{models.answer.map((model) => <tr key={keyOf(model)} className={model.enabled ? undefined : "md-off"}>
          <td><strong>{model.name}</strong>{model.name !== model.model && <span className="md-sub">{model.model}</span>}
            {model.restingUntil && <span className="md-sub md-warn">{t("models.models.resting", { time: time(model.restingUntil) })}</span>}</td>
          <td>{model.connectionName}</td>
          <td><span className="md-chips">{model.capabilities.map((each) => <span key={each} className="md-chip">{t(`models.capability.${each}`)}</span>)}</span>
            {model.corrected && <span className="md-sub">{t("models.models.corrected")}</span>}</td>
          <td>{model.price ? t("models.models.priceValue", { input: model.price.input, output: model.price.output }) : "—"}</td>
          <td>{model.private ? t("models.connections.stays") : t("models.connections.leaves")}</td>
          <td><label className="ad-switch"><input type="checkbox" role="switch" checked={turning[keyOf(model)] ?? model.enabled} disabled={!deployment}
            aria-label={t("models.models.turn", { name: model.name })} onChange={(event) => turn(model, event.target.checked)}/>
            <span>{turning[keyOf(model)] ?? model.enabled ? t("models.on") : t("models.off")}</span></label></td>
          <td className="md-row-actions"><button type="button" className="ad-button md-icon" disabled={!deployment} title={t("models.edit")}
            aria-label={t("models.models.editName", { name: model.name })} onClick={() => setEditing(model)}><Pencil size={16}/></button></td>
        </tr>)}</tbody>
      </table>)}
    {editing && <EditModel model={editing} onClose={() => setEditing(undefined)} onDone={models.reload}/>}
  </section>;
}

function EditModel({ model, onClose, onDone }: { model: Model; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [can, setCan] = useState(new Set(model.capabilities));
  const [input, setInput] = useState(model.price ? String(model.price.input) : "");
  const [output, setOutput] = useState(model.price ? String(model.price.output) : "");
  const priced = input.trim() !== "" && output.trim() !== "";
  return <FormDialog title={t("models.models.editTitle", { name: model.name })} action={t("models.save")} onClose={onClose}
    onSubmit={() => capability("models.model.update", {
      connection: model.connection, model: model.model, capabilities: capabilities.filter((each) => can.has(each)),
      price: priced ? { input: Number(input), output: Number(output) } : null,
    }).then(onDone)}>
    <p>{t("models.models.editLead")}</p>
    <fieldset className="md-choices"><legend>{t("models.models.can")}</legend>
      {capabilities.map((each) => <label key={each} className="md-check"><input type="checkbox" checked={can.has(each)}
        onChange={(event) => setCan((current) => { const next = new Set(current); if (event.target.checked) next.add(each); else next.delete(each); return next; })}/>
        {t(`models.capability.${each}`)}</label>)}
    </fieldset>
    <div className="md-fields">
      <label className="md-field">{t("models.models.priceIn")}<input type="number" min={0} step="any" value={input} onChange={(event) => setInput(event.target.value)}/></label>
      <label className="md-field">{t("models.models.priceOut")}<input type="number" min={0} step="any" value={output} onChange={(event) => setOutput(event.target.value)}/></label>
    </div>
  </FormDialog>;
}

/** What a feature sends and when it runs, as chips beside its name. */
function Declared({ feature }: { feature: Feature }) {
  const t = useT();
  return <span className="md-chips md-declared">
    {feature.new && <span className="md-chip md-new">{t("models.features.new")}</span>}
    <span className="md-chip">{t(`models.features.runs.${feature.runs}`)}</span>
    <span className="md-chip">{t("models.features.sends", { what: feature.sends.map((each) => t(`models.features.send.${each}`)).join(", ") })}</span>
  </span>;
}

/** A feature's name and sentence in the reader's language: from the owning module's own catalog. */
function useFeatureText() {
  const locale = useLocale();
  const fieldOf = (feature: Pick<Feature, "translations">, field: "name" | "description") => {
    if (!feature.translations) return undefined;
    const map: Record<string, string> = {};
    for (const [tag, entry] of Object.entries(feature.translations)) if (entry[field] !== undefined) map[tag] = entry[field]!;
    return map;
  };
  return {
    name: (feature: Pick<Feature, "id" | "name" | "translations">) => pickLocalized(feature.name, fieldOf(feature, "name"), locale, `models.feature.${feature.id}.name`),
    description: (feature: Pick<Feature, "id" | "description" | "translations">) => pickLocalized(feature.description, fieldOf(feature, "description"), locale, `models.feature.${feature.id}.description`),
  };
}

/**
 * Admin › Apps › AI models › Features (decision 0054; docs/design/models.md, section 6): every feature of every
 * installed module, off until an administrator turns it on and confirms its models. The defaults by kind are above,
 * named as what is proposed. Turning one on opens its uses with the proposal of each; Details shows each use's model,
 * fallbacks and switch, as the Uses tab did.
 */
function FeaturesTab({ deployment, setUp, onSetUp }: { deployment: boolean; setUp: boolean; onSetUp: (open: boolean) => void }) {
  const t = useT();
  const refusal = useRefusal();
  const text = useFeatureText();
  const features = useAnswer<{ defaults: { kind: string; model?: Ref }[]; features: Feature[] }>("models.feature.list");
  const models = useAnswer<Model[]>("models.model.list");
  const [failure, setFailure] = useState("");
  const [opening, setOpening] = useState<Feature>();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // A switch shows its new position at once, until the server's answer is read again.
  const [turning, setTurning] = useState<Record<string, boolean>>({});
  useEffect(() => setTurning({}), [features.answer]);
  const usable = (kind: string, needs: string[] = []) => (models.answer ?? []).filter((model) => model.enabled && [...(kind === "translation" && model.capabilities.includes("chat") ? ["chat"] : kindNeeds[kind] ?? []), ...needs].every((need) => model.capabilities.includes(need)));
  const label = (ref: Ref) => { const model = models.answer?.find((each) => same(each, ref)); return model ? `${model.name} · ${model.connectionName}` : ref.model; };
  const act = (work: Promise<unknown>) => {
    setFailure("");
    work.then(features.reload).catch((error: unknown) => { setFailure(refusal(error)); setTurning({}); features.reload(); });
  };
  const changeUse = (use: FeatureUse, fields: object) => act(capability("models.use.update", { use: use.id, expectedVersion: use.version, ...fields }));
  const list = features.answer?.features ?? [];
  const modules = [...new Set(list.map((feature) => feature.module))];
  return <section>
    <Failure text={features.failure || models.failure || failure}/>
    {!features.answer && !features.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {features.answer && <>
      <div className="md-heading">
        <p className="ad-message">{t("models.features.lead")}</p>
        <button type="button" className="ad-button primary" onClick={() => onSetUp(true)}>{t("models.setup.open")}</button>
      </div>
      <div className="ad-section">
        <h2>{t("models.defaults.title")}</h2>
        <p className="ad-message">{t("models.defaults.lead")}</p>
        <table className="ad-table md-table" aria-label={t("models.defaults.title")}>
          <tbody>{features.answer.defaults.map((entry) => <tr key={entry.kind}>
            <th scope="row" className="md-kind">{t(`models.kinds.${entry.kind}`)}<span className="md-sub">{t(`models.kinds.${entry.kind}.about`)}</span></th>
            <td><select className="ad-input md-select" aria-label={t("models.defaults.of", { kind: t(`models.kinds.${entry.kind}`) })} disabled={!deployment}
              value={entry.model ? keyOf(entry.model) : ""} onChange={(event) => act(capability("models.default.set", { kind: entry.kind, model: refOf(event.target.value) }))}>
              <option value="">{t("models.defaults.none")}</option>
              {usable(entry.kind).map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
            </select></td>
          </tr>)}</tbody>
        </table>
      </div>
      {modules.length === 0 && <p className="ad-message">{t("models.features.none")}</p>}
      {modules.map((module) => <div key={module} className="ad-section">
        <h2>{t("models.uses.module", { module })}</h2>
        <table className="ad-table md-table" aria-label={t("models.features.of", { module })}>
          <thead><tr><th>{t("models.features.feature")}</th><th>{t("models.uses.model")}</th><th>{t("models.features.calls")}</th><th>{t("models.uses.status")}</th><th>{t("models.models.on")}</th></tr></thead>
          <tbody>{list.filter((feature) => feature.module === module).map((feature) => {
            const on = turning[feature.id] ?? feature.enabled;
            const name = text.name(feature);
            return <Fragment key={feature.id}>
              <tr className={feature.enabled ? undefined : "md-off"} data-feature={feature.id}>
                <td><strong>{name}</strong><span className="md-sub">{text.description(feature)}</span><Declared feature={feature}/>
                  <button type="button" className="md-link" aria-expanded={Boolean(open[feature.id])} aria-label={t("models.features.detailsOf", { feature: name })}
                    onClick={() => setOpen((current) => ({ ...current, [feature.id]: !current[feature.id] }))}>{t("models.features.details")}</button></td>
                <td>{feature.uses.map((use) => <span key={use.id} className="md-use">{use.model ? label(use.model)
                  : use.proposal ? t("models.features.proposed", { model: label(use.proposal) }) : t("models.features.noProposal")}</span>)}</td>
                <td>{t("models.features.callsValue", { count: feature.calls })}</td>
                <td>{feature.withheld ? <span className="md-problem"><span className="ad-status not_loaded">{t("models.features.withheld")}</span>{t("models.features.withheldWhy")}</span>
                  : !feature.enabled ? <span className="ad-status not_loaded">{t("models.off")}</span>
                  : feature.availability.state === "ready" ? <span className="ad-status">{t("models.features.ready")}</span>
                  : <span className="md-problem"><span className="ad-status refused">{t(`models.state.${feature.availability.state}`)}</span>{feature.availability.reason}</span>}</td>
                <td><label className="ad-switch"><input type="checkbox" role="switch" checked={on} disabled={feature.withheld || turning[feature.id] !== undefined}
                  aria-label={t("models.features.turn", { feature: name })}
                  onChange={(event) => {
                    if (event.target.checked) { setOpening(feature); return; }
                    setTurning((current) => ({ ...current, [feature.id]: false }));
                    act(capability("models.feature.disable", { feature: feature.id, expectedVersion: feature.version }));
                  }}/>
                  <span>{on ? t("models.on") : t("models.off")}</span></label></td>
              </tr>
              {open[feature.id] && feature.uses.map((use) => <tr key={use.id} className={`md-use-row${use.enabled ? "" : " md-off"}`}>
                <td><span className="md-indent"><strong>{use.label}</strong><span className="md-sub">{use.description}</span>
                  <span className="md-sub"><code className="ad-code">{use.id}</code> · {t(`models.kinds.${use.kind}`)}</span></span></td>
                <td><select className="ad-input md-select" aria-label={t("models.uses.modelOf", { use: use.label })} value={use.model ? keyOf(use.model) : ""}
                  onChange={(event) => changeUse(use, { model: refOf(event.target.value) })}>
                  <option value="">{t("models.features.noModel")}</option>
                  {usable(use.kind, use.needs).map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
                </select>
                <Fallbacks use={use} options={usable(use.kind, use.needs)} label={label} onChange={(fallbacks) => changeUse(use, { fallbacks })}/></td>
                <td/>
                <td>{use.availability.state === "ready" ? <span className="ad-status">{t("models.features.ready")}</span>
                  : <span className="md-problem"><span className={`ad-status ${use.availability.state === "not_enabled" ? "not_loaded" : "refused"}`}>{t(`models.state.${use.availability.state}`)}</span>{use.availability.reason}</span>}</td>
                <td><label className="ad-switch"><input type="checkbox" role="switch" checked={use.enabled} aria-label={t("models.uses.turn", { use: use.label })}
                  onChange={(event) => changeUse(use, { enabled: event.target.checked })}/>
                  <span>{use.enabled ? t("models.on") : t("models.off")}</span></label></td>
              </tr>)}
            </Fragment>;
          })}</tbody>
        </table>
      </div>)}
      {opening && <TurnOn feature={opening} usable={usable} label={label} onClose={() => setOpening(undefined)} onDone={features.reload}/>}
      {setUp && <QuickSetUp features={list} label={label} onClose={() => onSetUp(false)} onDone={features.reload}/>}
    </>}
  </section>;
}

/** Turning a feature on: what it sends and when it runs, and the model of each use, proposed, to confirm or change. */
function TurnOn({ feature, usable, label, onClose, onDone }: {
  feature: Feature; usable: (kind: string, needs?: string[]) => Model[]; label: (ref: Ref) => string; onClose: () => void; onDone: () => void;
}) {
  const t = useT();
  const text = useFeatureText();
  const live = feature.uses.filter((use) => use.enabled);
  const [chosen, setChosen] = useState<Record<string, string>>(() => Object.fromEntries(live.map((use) => [use.id, use.proposal ? keyOf(use.proposal) : ""])));
  const missing = live.some((use) => !chosen[use.id]);
  return <FormDialog title={t("models.features.turnOnTitle", { feature: text.name(feature) })} action={t("models.features.turnOn")} disabled={missing} onClose={onClose} onReload={onDone}
    onSubmit={() => capability("models.feature.enable", {
      feature: feature.id, expectedVersion: feature.version, uses: live.map((use) => ({ use: use.id, model: refOf(chosen[use.id]) })),
    }).then(onDone)}>
    <p>{text.description(feature)}</p>
    <p className="md-hint">{t(`models.features.runs.${feature.runs}.about`)} {t("models.features.sends", { what: feature.sends.map((each) => t(`models.features.send.${each}`)).join(", ") })}</p>
    {live.map((use) => <label key={use.id} className="md-field">{t("models.uses.modelOf", { use: use.label })}
      <select value={chosen[use.id]} onChange={(event) => setChosen((current) => ({ ...current, [use.id]: event.target.value }))}>
        <option value="">{t("models.features.choose")}</option>
        {usable(use.kind, use.needs).map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
      </select>
      {use.proposal && <span className="md-sub">{t("models.features.proposalWhy")}</span>}
    </label>)}
    {missing && <p className="md-hint">{t("models.features.needsModel")}</p>}
  </FormDialog>;
}

/**
 * The quick set-up (decision 0054, point 4): one screen with every feature, ticked where its module proposes it and it
 * does not run by itself, with the model proposed. Confirming turns the ticked ones on exactly as the list would.
 */
function QuickSetUp({ features, label, onClose, onDone }: { features: Feature[]; label: (ref: Ref) => string; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const text = useFeatureText();
  const ready = (feature: Feature) => !feature.withheld && feature.uses.filter((use) => use.enabled).every((use) => use.model ?? use.proposal);
  const [ticked, setTicked] = useState(() => new Set(features.filter((feature) => !feature.enabled && feature.proposed && feature.runs === "asked" && ready(feature)).map((feature) => feature.id)));
  const choosable = features.filter((feature) => !feature.enabled);
  return <FormDialog title={t("models.setup.title")} action={t("models.setup.confirm")} disabled={ticked.size === 0} onClose={onClose}
    onSubmit={() => capability("models.setup.confirm", { features: [...ticked] }).then(onDone)}>
    <p>{t("models.setup.lead")}</p>
    {choosable.length === 0 && <p className="md-hint">{t("models.setup.allOn")}</p>}
    <ul className="md-setup" aria-label={t("models.setup.title")}>{choosable.map((feature) => {
      const name = text.name(feature);
      const model = feature.uses.map((use) => use.model ?? use.proposal).find(Boolean);
      return <li key={feature.id}>
        <label className="md-check"><input type="checkbox" checked={ticked.has(feature.id)} disabled={!ready(feature)}
          onChange={(event) => setTicked((current) => { const next = new Set(current); if (event.target.checked) next.add(feature.id); else next.delete(feature.id); return next; })}/>
          <span><strong>{name}</strong><span className="md-sub">{!ready(feature) ? (feature.withheld ? t("models.features.withheldWhy") : t("models.setup.noProposal"))
            : model ? t("models.features.proposed", { model: label(model) }) : ""}</span>
            <Declared feature={feature}/></span></label>
      </li>;
    })}</ul>
  </FormDialog>;
}

/** The features that came with a module installed or an upgrade, told to the organization's administrators once. */
function NewFeatures() {
  const t = useT();
  const text = useFeatureText();
  const features = useAnswer<{ features: Feature[] }>("models.feature.list");
  const [gone, setGone] = useState(false);
  const fresh = (features.answer?.features ?? []).filter((feature) => feature.new);
  if (gone || fresh.length === 0) return null;
  return <div className="md-notice" role="status">
    <p>{t("models.features.arrived", { count: fresh.length, names: fresh.map((feature) => text.name(feature)).join(", ") })}</p>
    <a className="md-notice-link" href="#/admin/p/models.ai/features">{t("models.features.review")}</a>
    <button type="button" className="text-button" onClick={() => { setGone(true); void capability("models.feature.acknowledge", {}).catch(() => setGone(false)); }}>{t("models.features.gotIt")}</button>
  </div>;
}

function Fallbacks({ use, options, label, onChange }: { use: Pick<Use, "label" | "model" | "fallbacks">; options: Model[]; label: (ref: Ref) => string; onChange: (fallbacks: Ref[]) => void }) {
  const t = useT();
  const left = options.filter((model) => !use.fallbacks.some((ref) => same(ref, model)) && !same(model, use.model));
  return <div className="md-fallbacks">
    {use.fallbacks.length > 0 && <ol>{use.fallbacks.map((ref) => <li key={keyOf(ref)}>{label(ref)}
      <button type="button" className="md-unlink" aria-label={t("models.uses.removeFallback", { model: label(ref) })} title={t("models.remove")}
        onClick={() => onChange(use.fallbacks.filter((each) => !same(each, ref)))}><X size={14}/></button></li>)}</ol>}
    {left.length > 0 && <select className="ad-input md-select" aria-label={t("models.uses.addFallback", { use: use.label })} value=""
      onChange={(event) => { const ref = refOf(event.target.value); if (ref) onChange([...use.fallbacks, ref]); }}>
      <option value="">{t("models.uses.add")}</option>
      {left.map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
    </select>}
  </div>;
}

function UsageTab() {
  const t = useT();
  const locale = useLocale();
  const [outcome, setOutcome] = useState("");
  const [meter, setMeter] = useState("");
  const [shown, setShown] = useState<Usage[]>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState("");
  const pass = useRef(0);
  const load = useCallback(async (last?: Usage) => {
    const request = ++pass.current;
    setLoading(true);
    setFailure("");
    if (!last) { setShown(undefined); setHasMore(false); }
    try {
      const page = await capability<Usage[]>("models.usage.list", {
        ...(outcome ? { outcome } : {}), ...(meter ? { meter } : {}), ...(last ? { before: last.at, beforeId: last.id } : {}), limit: 50,
      });
      if (request !== pass.current) return;
      setShown((previous) => last ? [...previous ?? [], ...page] : page);
      setHasMore(page.length === 50);
    } catch (error) {
      if (request === pass.current) setFailure(errorText(error));
    } finally {
      if (request === pass.current) setLoading(false);
    }
  }, [outcome, meter]);
  useEffect(() => { void load(); return () => { pass.current++; }; }, [load]);
  const when = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(at);
  const number = (value: number | undefined) => value === undefined ? "—" : new Intl.NumberFormat(locale).format(value);
  const cost = (micros: number | undefined) => micros === undefined ? "—" : new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 6 }).format(micros / 1e6);
  return <section>
    <div className="ad-filters">
      <select className="ad-input" aria-label={t("models.usage.outcome")} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
        <option value="">{t("models.usage.every")}</option>
        {["done", "failed", "rate_limited", "timeout", "waited", "cancelled"].map((each) => <option key={each} value={each}>{t(`models.outcome.${each}`)}</option>)}
      </select>
      <select className="ad-input" aria-label={t("models.usage.meter")} value={meter} onChange={(event) => setMeter(event.target.value)}>
        <option value="">{t("models.usage.everyMeter")}</option>
        {meters.map((each) => <option key={each} value={each}>{t(`models.meter.${each}`)}</option>)}
      </select>
      <button type="button" className="ad-button" onClick={() => void load()}>{t("models.usage.refresh")}</button>
    </div>
    <p className="md-hint">{t("models.usage.lead")}</p>
    <p className="md-hint">{t("models.usage.outside")}</p>
    <Failure text={failure}/>
    {!shown && !failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {shown && (shown.length === 0 ? <p className="ad-message">{t("models.usage.none")}</p>
      : <table className="ad-table md-table" aria-label={t("models.tab.usage")}>
        <thead><tr><th>{t("models.usage.when")}</th><th>{t("models.uses.use")}</th><th>{t("models.usage.who")}</th><th>{t("models.usage.meter")}</th><th>{t("models.models.model")}</th>
          <th>{t("models.usage.tokens")}</th><th>{t("models.usage.cost")}</th><th>{t("models.usage.time")}</th><th>{t("models.usage.outcome")}</th></tr></thead>
        <tbody>{shown.map((entry) => <tr key={entry.id}>
          <td>{when(entry.at)}</td>
          <td><code className="ad-code">{entry.use}</code>{entry.attempt > 0 && <span className="md-sub">{t("models.usage.fallback", { count: entry.attempt })}</span>}</td>
          <td>{entry.actor.name}</td>
          <td>{t(`models.meter.${entry.meter}`)}
            {entry.place && <span className="md-sub">{entry.place.id}</span>}
            {entry.app && <span className="md-sub">{t("models.usage.through", { app: entry.app.name })}</span>}</td>
          <td>{entry.model}<span className="md-sub">{entry.connectionName ?? entry.connection}</span></td>
          <td>{t("models.usage.tokensValue", { input: number(entry.inputTokens), output: number(entry.outputTokens) })}</td>
          <td>{cost(entry.costMicros)}</td>
          <td>{t("models.usage.seconds", { seconds: (entry.durationMs / 1000).toFixed(1) })}</td>
          <td><span className={`ad-status ${entry.outcome === "done" ? "" : entry.outcome === "waited" || entry.outcome === "rate_limited" ? "task-waiting" : "refused"}`}>{t(`models.outcome.${entry.outcome}`)}</span>
            {entry.detail && <span className="md-sub">{entry.detail}</span>}</td>
        </tr>)}</tbody>
      </table>)}
    {hasMore && shown && <button type="button" className="ad-button ad-more" disabled={loading} onClick={() => void load(shown.at(-1))}>{t("models.usage.more")}</button>}
  </section>;
}

interface PolicySetting { key: string; value?: unknown; source: string; locked?: { by: string; reason: string }; version: number }
interface Policy {
  settings: PolicySetting[];
  budget: { month: number; spentMicros: number; meters: Record<Meter, number>; limitMicros?: number; personLimitMicros?: number; state: "ok" | "warning" | "reached"; warnPercent: number; interactive: "refuse" | "warn" };
  models: (Ref & { name: string; connectionName: string; private: boolean; enabled: boolean; allowed: boolean })[];
  dataKinds: string[];
}
/** The policy's settings by the last part of their keys, as models.policy.get lists them. */
const policy = {
  allowed: "allowedModels", personal: "personalChoice", privateData: "privateData", limit: "monthlyLimit", quota: "personMonthlyLimit", warn: "warnPercent", interactive: "interactive",
  ownWork: "ownWorkMonthlyLimit", conversations: "conversationMonthlyLimit", meeting: "meetingLimit", space: "spaceMonthlyLimit",
} as const;
const monthlyAmounts = [[policy.limit, "models.policies.limit"], [policy.quota, "models.policies.quota"],
  [policy.ownWork, "models.policies.ownWorkLimit"], [policy.conversations, "models.policies.conversationLimit"],
  [policy.meeting, "models.policies.meetingLimit"], [policy.space, "models.policies.spaceLimit"]] as const;
const allowanceFields = [
  ["docStyleImitation", "models.policies.allowance.docStyleImitation"],
  ["imageGeneration", "models.policies.allowance.imageGeneration"],
  ["presentationGeneration", "models.policies.allowance.presentationGeneration"],
  ["sheetGeneration", "models.policies.allowance.sheetGeneration"],
  ["sheetCanvas", "models.policies.allowance.sheetCanvas"],
  ["pdfSpokenSummary", "models.policies.allowance.pdfSpokenSummary"],
  ["driveOrganize", "models.policies.allowance.driveOrganize"],
] as const;

/**
 * The organization's policy (A2): the models allowed, whether people choose their own, the data kept on the
 * company's own servers, and the budgets with what was spent this month. Each part is a setting, changed with
 * Admin's capability for settings against the version the policy was read at; a locked one is shown with the reason.
 */
function PoliciesTab() {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const read = useAnswer<Policy>("models.policy.get");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [budget, setBudget] = useState<Record<string, string>>({});
  const [allowances, setAllowances] = useState<Record<string, string>>({});
  const setting = (name: string) => read.answer?.settings.find((entry) => entry.key.endsWith(`.${name}`));
  useEffect(() => {
    const value = (name: string) => { const found = read.answer?.settings.find((entry) => entry.key.endsWith(`.${name}`))?.value; return found === undefined ? "" : String(found); };
    setBudget({ ...Object.fromEntries(monthlyAmounts.map(([name]) => [name, value(name)])), [policy.warn]: value(policy.warn), [policy.interactive]: value(policy.interactive) || "warn" });
    setAllowances(Object.fromEntries(allowanceFields.map(([name]) => [name, value(name)])));
  }, [read.answer]);
  /** Saves settings one after the other, each against the version read; then reads the policy again. */
  async function save(changes: { key: string; value: unknown }[]) {
    setBusy(true);
    setFailure("");
    try {
      for (const { key: name, value } of changes) {
        const current = setting(name);
        if (!current) continue;
        await capability("admin.setting.change", { key: current.key, expectedVersion: current.version, ...(value === undefined ? {} : { value }) });
      }
    } catch (error) { setFailure(refusal(error)); }
    setBusy(false);
    read.reload();
  }
  const money = (micros: number) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(micros / 1e6);
  const month = (at: number) => new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(at);
  const locked = (key: string) => setting(key)?.locked;
  const Lock = ({ name }: { name: string }) => { const lock = locked(name); return lock ? <p className="md-hint">{t("models.policies.locked", { reason: lock.reason })}</p> : null; };
  if (!read.answer) return <section>{read.failure ? <Failure text={read.failure}/> : <p className="ad-message" role="status">{t("models.loading")}</p>}</section>;
  const { budget: spent, models, dataKinds } = read.answer;
  const allowedList = setting(policy.allowed)?.value as string[] | undefined;
  const limited = allowedList !== undefined;
  const allowed = new Set(models.filter((model) => model.allowed).map(keyOf));
  const kept = new Set((setting(policy.privateData)?.value as string[] | undefined) ?? []);
  const personal = setting(policy.personal)?.value !== false;
  const amount = (key: string) => budget[key]?.trim() ? Number(budget[key]) : undefined;
  const allowanceAmount = (key: string) => allowances[key]?.trim() ? Number(allowances[key]) : undefined;
  return <section>
    <p className="ad-message">{t("models.policies.lead")}</p>
    <Failure text={failure}/>

    <div className="ad-section">
      <h2 id="md-policy-models">{t("models.policies.models")}</h2>
      <p className="md-hint">{t("models.policies.modelsLead")}</p>
      <label className="md-check"><input type="checkbox" checked={limited} disabled={busy || Boolean(locked(policy.allowed))}
        onChange={(event) => void save([{ key: policy.allowed, value: event.target.checked ? models.map(keyOf) : undefined }])}/>{t("models.policies.limitModels")}</label>
      <Lock name={policy.allowed}/>
      {models.length === 0 ? <p className="ad-message">{t("models.models.none")}</p>
        : <table className="ad-table md-table" aria-labelledby="md-policy-models">
          <thead><tr><th>{t("models.models.model")}</th><th>{t("models.models.connection")}</th><th>{t("models.connections.data")}</th><th>{t("models.policies.allowed")}</th></tr></thead>
          <tbody>{models.map((model) => <tr key={keyOf(model)} className={model.enabled ? undefined : "md-off"}>
            <td><strong>{model.name}</strong>{model.name !== model.model && <span className="md-sub">{model.model}</span>}</td>
            <td>{model.connectionName}</td>
            <td>{model.private ? t("models.connections.stays") : t("models.connections.leaves")}</td>
            <td><label className="ad-switch"><input type="checkbox" role="switch" checked={allowed.has(keyOf(model))} disabled={busy || !limited || Boolean(locked(policy.allowed))}
              aria-label={t("models.policies.allow", { name: model.name, connection: model.connectionName })}
              onChange={(event) => void save([{ key: policy.allowed, value: models.map(keyOf).filter((each) => each === keyOf(model) ? event.target.checked : allowed.has(each)) }])}/>
              <span>{allowed.has(keyOf(model)) ? t("models.policies.yes") : t("models.policies.no")}</span></label></td>
          </tr>)}</tbody>
        </table>}
      <label className="md-check"><input type="checkbox" checked={personal} disabled={busy || Boolean(locked(policy.personal))}
        onChange={(event) => void save([{ key: policy.personal, value: event.target.checked }])}/>{t("models.policies.personal")}</label>
      <p className="md-hint">{t("models.policies.personalLead")}</p>
      <Lock name={policy.personal}/>
    </div>

    <div className="ad-section">
      <h2>{t("models.policies.data")}</h2>
      <p className="md-hint">{t("models.policies.dataLead")}</p>
      <fieldset className="md-choices"><legend>{t("models.policies.dataKinds")}</legend>
        {dataKinds.map((kind) => <label key={kind} className="md-check"><input type="checkbox" checked={kept.has(kind)} disabled={busy || Boolean(locked(policy.privateData))}
          onChange={(event) => { const next = dataKinds.filter((each) => each === kind ? event.target.checked : kept.has(each)); void save([{ key: policy.privateData, value: next.length ? next : undefined }]); }}/>
          {t(`models.data.${kind}`)}</label>)}
      </fieldset>
      <Lock name={policy.privateData}/>
      <p className="md-hint">{t("models.policies.regions")}</p>
    </div>

    <div className="ad-section">
      <h2>{t("models.policies.budget")}</h2>
      <p className="ad-message" role="status">{spent.limitMicros === undefined
        ? t("models.policies.spentNoLimit", { spent: money(spent.spentMicros), month: month(spent.month) })
        : t("models.policies.spent", { spent: money(spent.spentMicros), limit: money(spent.limitMicros), month: month(spent.month) })}
        {spent.state !== "ok" && <span className={`ad-status ${spent.state === "reached" ? "refused" : "task-waiting"} md-state`}>{t(`models.policies.state.${spent.state}`)}</span>}</p>
      {/* The inside agents' lines apart from the workspace's services; every line counts against the budget (AGP-073). */}
      <table className="ad-table md-table md-meters" aria-label={t("models.policies.byMeter")}>
        <tbody>{meters.map((line) => <tr key={line}><th scope="row">{t(`models.meter.${line}`)}</th><td>{money(spent.meters[line])}</td></tr>)}</tbody>
      </table>
      <form onSubmit={(event) => {
        event.preventDefault();
        void save([
          ...monthlyAmounts.map(([key]) => ({ key, value: amount(key) })),
          { key: policy.warn, value: amount(policy.warn) }, { key: policy.interactive, value: budget[policy.interactive] },
          ...allowanceFields.map(([key]) => ({ key, value: allowanceAmount(key) })),
        ].filter(({ key, value }) => (setting(key)?.value ?? undefined) !== value && !locked(key)));
      }}>
        <div className="md-fields md-budget">
          {monthlyAmounts.map(([name, label]) => <label key={name} className="md-field">{t(label)}<input type="number" min={0} step="any"
            disabled={busy || Boolean(locked(name))} value={budget[name] ?? ""} placeholder={t("models.policies.none")}
            onChange={(event) => setBudget((current) => ({ ...current, [name]: event.target.value }))}/><Lock name={name}/></label>)}
          <label className="md-field">{t("models.policies.warn")}<input type="number" min={1} max={100} value={budget[policy.warn] ?? ""}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.warn]: event.target.value }))}/></label>
          <label className="md-field">{t("models.policies.interactive")}<select value={budget[policy.interactive] ?? "warn"}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.interactive]: event.target.value }))}>
            <option value="warn">{t("models.policies.interactive.warn")}</option><option value="refuse">{t("models.policies.interactive.refuse")}</option>
          </select></label>
        </div>
        <p className="md-hint">{t("models.policies.budgetLead")}</p>
        <p className="md-hint">{t("models.policies.agentLimits")}</p>
        <h3>{t("models.policies.allowances")}</h3>
        <p className="md-hint">{t("models.policies.allowancesLead")}</p>
        <div className="md-fields md-budget">
          {allowanceFields.map(([name, label]) => <label key={name} className="md-field">{t(label)}<input type="number" min={0} max={1000000} step={1}
            disabled={busy || Boolean(locked(name))} value={allowances[name] ?? ""}
            onChange={(event) => setAllowances((current) => ({ ...current, [name]: event.target.value }))}/><Lock name={name}/></label>)}
        </div>
        <button className="ad-button primary" disabled={busy}>{t("models.save")}</button>
      </form>
    </div>
    <p className="md-hint">{t("models.policies.diagnosis")}</p>
  </section>;
}
