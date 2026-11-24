import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { CapabilityRefusal, callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Pencil, Plus, RotateCw, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { administers } from "@open-workspace/core/organization";
import "./models.css";

/*
 * Admin › Apps › AI models (docs/design/models.md, section 6), where Google's Admin console keeps its generative AI
 * settings, under Apps. Connections, Models, Uses, Policies and Usage are tabs of one page. Every action calls the
 * models module's capabilities, or Admin's for a setting of the policy, which decide what the reader may do
 * whatever the page shows: the deployment's administrators connect providers and set the defaults, an organization's
 * choose the model of each use and whether it is on. A key is typed once and only ever said to be set or not.
 */

interface Preset { id: string; name: string; address?: string; key: "required" | "optional"; description: string }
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
interface Usage {
  id: string; at: number; actor: { id: string; name: string }; module: string; use: string; connection: string; connectionName?: string; model: string;
  inputTokens?: number; outputTokens?: number; costMicros?: number; durationMs: number; outcome: string; detail?: string; attempt: number;
}

const tabs = ["connections", "models", "uses", "policies", "usage"] as const;
type Tab = (typeof tabs)[number];
const capabilities = ["chat", "tools", "structured-output", "images-in", "reasoning", "embedding", "transcription", "speech", "translation"];
const kindNeeds: Record<string, string[]> = { chat: ["chat"], fast: ["chat"], vision: ["chat", "images-in"], embedding: ["embedding"], speech: ["speech"], transcription: ["transcription"], translation: ["translation"] };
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
  const tab: Tab = (tabs as readonly string[]).includes(route.split("/")[0]) ? route.split("/")[0] as Tab : "connections";
  return <>
    <h1>{t("models.title")}</h1>
    <p className="ad-lead">{t("models.lead")}</p>
    <div className="md-tabs" role="tablist" aria-label={t("models.title")}>
      {tabs.map((each) => <a key={each} role="tab" aria-selected={tab === each} className="md-tab" href={`#/admin/p/models.ai/${each}`}>{t(`models.tab.${each}`)}</a>)}
    </div>
    {!reader.administers && <p className="ad-message">{t("models.notAdministrator")}</p>}
    {reader.administers && tab === "connections" && <ConnectionsTab deployment={reader.deployment}/>}
    {reader.administers && tab === "models" && <ModelsTab deployment={reader.deployment}/>}
    {reader.administers && tab === "uses" && <UsesTab deployment={reader.deployment}/>}
    {reader.administers && tab === "policies" && <PoliciesTab/>}
    {reader.administers && tab === "usage" && <UsageTab/>}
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
  const [own, setOwn] = useState(false);
  const chosen = presets.find((each) => each.id === preset);
  const missing = !chosen || (!chosen.address && !address.trim()) || (chosen.key === "required" && !key.trim());
  return <FormDialog title={t("models.connections.add")} action={t("models.connections.addAction")} disabled={missing} onClose={onClose}
    onSubmit={() => capability("models.connection.create", {
      preset, ...(name.trim() ? { name: name.trim() } : {}), ...(address.trim() ? { address: address.trim() } : {}), ...(key.trim() ? { key: key.trim() } : {}),
      ...(region.trim() ? { region: region.trim() } : {}), private: own,
    }).then(onDone)}>
    <p>{t("models.connections.addLead")}</p>
    <label className="md-field">{t("models.connections.kind")}
      <select value={preset} onChange={(event) => setPreset(event.target.value)}>{presets.map((each) => <option key={each.id} value={each.id}>{each.name}</option>)}</select></label>
    {chosen && <p className="md-hint">{chosen.description}</p>}
    <label className="md-field">{t("models.name")}<input value={name} placeholder={chosen?.name} onChange={(event) => setName(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.address")}
      <input type="url" value={address} placeholder={chosen?.address ?? t("models.connections.addressHint")} required={!chosen?.address} onChange={(event) => setAddress(event.target.value)}/></label>
    <label className="md-field">{t("models.connections.key")}
      <input type="password" value={key} autoComplete="off" required={chosen?.key === "required"} onChange={(event) => setKey(event.target.value)}/></label>
    <p className="md-hint">{t("models.connections.keyHint")}</p>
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

function UsesTab({ deployment }: { deployment: boolean }) {
  const t = useT();
  const refusal = useRefusal();
  const uses = useAnswer<{ defaults: { kind: string; model?: Ref }[]; uses: Use[] }>("models.use.list");
  const models = useAnswer<Model[]>("models.model.list");
  const [failure, setFailure] = useState("");
  // A switch shows its new position at once, until the server's answer is read again.
  const [turning, setTurning] = useState<Record<string, boolean>>({});
  useEffect(() => setTurning({}), [uses.answer]);
  const usable = (kind: string, needs: string[] = []) => (models.answer ?? []).filter((model) => model.enabled && [...(kind === "translation" && model.capabilities.includes("chat") ? ["chat"] : kindNeeds[kind] ?? []), ...needs].every((need) => model.capabilities.includes(need)));
  const label = (ref: Ref) => { const model = models.answer?.find((each) => same(each, ref)); return model ? `${model.name} · ${model.connectionName}` : ref.model; };
  const act = (work: Promise<unknown>) => {
    setFailure("");
    work.then(uses.reload).catch((error: unknown) => { setFailure(refusal(error)); setTurning({}); uses.reload(); });
  };
  const change = (use: Use, fields: object) => act(capability("models.use.update", { use: use.id, expectedVersion: use.version, ...fields }));
  const modules = [...new Set((uses.answer?.uses ?? []).map((use) => use.module))];
  return <section>
    <Failure text={uses.failure || models.failure || failure}/>
    {!uses.answer && !uses.failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {uses.answer && <>
      <div className="ad-section">
        <h2>{t("models.defaults.title")}</h2>
        <p className="ad-message">{t("models.defaults.lead")}</p>
        <table className="ad-table md-table" aria-label={t("models.defaults.title")}>
          <tbody>{uses.answer.defaults.map((entry) => <tr key={entry.kind}>
            <th scope="row" className="md-kind">{t(`models.kinds.${entry.kind}`)}<span className="md-sub">{t(`models.kinds.${entry.kind}.about`)}</span></th>
            <td><select className="ad-input md-select" aria-label={t("models.defaults.of", { kind: t(`models.kinds.${entry.kind}`) })} disabled={!deployment}
              value={entry.model ? keyOf(entry.model) : ""} onChange={(event) => act(capability("models.default.set", { kind: entry.kind, model: refOf(event.target.value) }))}>
              <option value="">{t("models.defaults.none")}</option>
              {usable(entry.kind).map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
            </select></td>
          </tr>)}</tbody>
        </table>
      </div>
      {modules.length === 0 && <p className="ad-message">{t("models.uses.none")}</p>}
      {modules.map((module) => <div key={module} className="ad-section">
        <h2>{t("models.uses.module", { module })}</h2>
        <table className="ad-table md-table" aria-label={t("models.uses.of", { module })}>
          <thead><tr><th>{t("models.uses.use")}</th><th>{t("models.uses.model")}</th><th>{t("models.uses.fallbacks")}</th><th>{t("models.uses.status")}</th><th>{t("models.models.on")}</th></tr></thead>
          <tbody>{(uses.answer?.uses ?? []).filter((use) => use.module === module).map((use) => <tr key={use.id} className={use.enabled ? undefined : "md-off"}>
            <td><strong>{use.label}</strong><span className="md-sub">{use.description}</span><span className="md-sub"><code className="ad-code">{use.id}</code> · {t(`models.kinds.${use.kind}`)}</span></td>
            <td><select className="ad-input md-select" aria-label={t("models.uses.modelOf", { use: use.label })} value={use.model ? keyOf(use.model) : ""}
              onChange={(event) => change(use, { model: refOf(event.target.value) })}>
              <option value="">{t("models.uses.byDefault")}</option>
              {usable(use.kind, use.needs).map((model) => <option key={keyOf(model)} value={keyOf(model)}>{label(model)}</option>)}
            </select></td>
            <td><Fallbacks use={use} options={usable(use.kind, use.needs)} label={label} onChange={(fallbacks) => change(use, { fallbacks })}/></td>
            <td>{use.availability.state === "ready"
              ? <span className="ad-status">{t("models.uses.ready", { model: use.serving[0] ? label(use.serving[0]) : "" })}</span>
              : <span className="md-problem"><span className={`ad-status ${use.availability.state === "not_enabled" ? "not_loaded" : "refused"}`}>{t(`models.state.${use.availability.state}`)}</span>{use.availability.reason}</span>}</td>
            <td><label className="ad-switch"><input type="checkbox" role="switch" checked={turning[use.id] ?? use.enabled} disabled={turning[use.id] !== undefined} aria-label={t("models.uses.turn", { use: use.label })}
              onChange={(event) => { setTurning((current) => ({ ...current, [use.id]: event.target.checked })); change(use, { enabled: event.target.checked }); }}/>
              <span>{turning[use.id] ?? use.enabled ? t("models.on") : t("models.off")}</span></label></td>
          </tr>)}</tbody>
        </table>
      </div>)}
    </>}
  </section>;
}

function Fallbacks({ use, options, label, onChange }: { use: Use; options: Model[]; label: (ref: Ref) => string; onChange: (fallbacks: Ref[]) => void }) {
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
        ...(outcome ? { outcome } : {}), ...(last ? { before: last.at, beforeId: last.id } : {}), limit: 50,
      });
      if (request !== pass.current) return;
      setShown((previous) => last ? [...previous ?? [], ...page] : page);
      setHasMore(page.length === 50);
    } catch (error) {
      if (request === pass.current) setFailure(errorText(error));
    } finally {
      if (request === pass.current) setLoading(false);
    }
  }, [outcome]);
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
      <button type="button" className="ad-button" onClick={() => void load()}>{t("models.usage.refresh")}</button>
    </div>
    <p className="md-hint">{t("models.usage.lead")}</p>
    <Failure text={failure}/>
    {!shown && !failure && <p className="ad-message" role="status">{t("models.loading")}</p>}
    {shown && (shown.length === 0 ? <p className="ad-message">{t("models.usage.none")}</p>
      : <table className="ad-table md-table" aria-label={t("models.tab.usage")}>
        <thead><tr><th>{t("models.usage.when")}</th><th>{t("models.uses.use")}</th><th>{t("models.usage.who")}</th><th>{t("models.models.model")}</th>
          <th>{t("models.usage.tokens")}</th><th>{t("models.usage.cost")}</th><th>{t("models.usage.time")}</th><th>{t("models.usage.outcome")}</th></tr></thead>
        <tbody>{shown.map((entry) => <tr key={entry.id}>
          <td>{when(entry.at)}</td>
          <td><code className="ad-code">{entry.use}</code>{entry.attempt > 0 && <span className="md-sub">{t("models.usage.fallback", { count: entry.attempt })}</span>}</td>
          <td>{entry.actor.name}</td>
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
  budget: { month: number; spentMicros: number; limitMicros?: number; personLimitMicros?: number; state: "ok" | "warning" | "reached"; warnPercent: number; interactive: "refuse" | "warn" };
  models: (Ref & { name: string; connectionName: string; private: boolean; enabled: boolean; allowed: boolean })[];
  dataKinds: string[];
}
/** The policy's settings by the last part of their keys, as models.policy.get lists them. */
const policy = {
  allowed: "allowedModels", personal: "personalChoice", privateData: "privateData", limit: "monthlyLimit", quota: "personMonthlyLimit", warn: "warnPercent", interactive: "interactive",
} as const;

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
  const setting = (name: string) => read.answer?.settings.find((entry) => entry.key.endsWith(`.${name}`));
  useEffect(() => {
    const value = (name: string) => { const found = read.answer?.settings.find((entry) => entry.key.endsWith(`.${name}`))?.value; return found === undefined ? "" : String(found); };
    setBudget({ [policy.limit]: value(policy.limit), [policy.quota]: value(policy.quota), [policy.warn]: value(policy.warn), [policy.interactive]: value(policy.interactive) || "warn" });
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
      <form onSubmit={(event) => {
        event.preventDefault();
        void save([
          { key: policy.limit, value: amount(policy.limit) }, { key: policy.quota, value: amount(policy.quota) },
          { key: policy.warn, value: amount(policy.warn) }, { key: policy.interactive, value: budget[policy.interactive] },
        ].filter(({ key, value }) => (setting(key)?.value ?? undefined) !== value && !locked(key)));
      }}>
        <div className="md-fields md-budget">
          <label className="md-field">{t("models.policies.limit")}<input type="number" min={0} step="any" value={budget[policy.limit] ?? ""} placeholder={t("models.policies.none")}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.limit]: event.target.value }))}/></label>
          <label className="md-field">{t("models.policies.quota")}<input type="number" min={0} step="any" value={budget[policy.quota] ?? ""} placeholder={t("models.policies.none")}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.quota]: event.target.value }))}/></label>
          <label className="md-field">{t("models.policies.warn")}<input type="number" min={1} max={100} value={budget[policy.warn] ?? ""}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.warn]: event.target.value }))}/></label>
          <label className="md-field">{t("models.policies.interactive")}<select value={budget[policy.interactive] ?? "warn"}
            onChange={(event) => setBudget((current) => ({ ...current, [policy.interactive]: event.target.value }))}>
            <option value="warn">{t("models.policies.interactive.warn")}</option><option value="refuse">{t("models.policies.interactive.refuse")}</option>
          </select></label>
        </div>
        <p className="md-hint">{t("models.policies.budgetLead")}</p>
        <button className="ad-button primary" disabled={busy}>{t("models.save")}</button>
      </form>
    </div>
    <p className="md-hint">{t("models.policies.diagnosis")}</p>
  </section>;
}
