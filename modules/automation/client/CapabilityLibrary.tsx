import { useState } from "react";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import { insertTask } from "@open-workspace/automation-contracts/tree";
import { capabilityCatalog } from "@open-workspace/client-core/capabilities";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import { api, useLoaded } from "./api";
import { CapabilityPicker, useShortcuts } from "./CapabilityPicker";
import { describeFlow, taskFor, types, type Entry } from "./discovery";
import { emptyFlow, open } from "./Home";
import { actionDescription, availabilityHint } from "./labels";

type Reference = { id: string; name: string };

function usageIndex(items: (Reference & { definition?: FlowDocument })[], t: ReturnType<typeof useT>) {
  const index = { calls: new Map<string, Reference[]>(), events: new Map<string, Reference[]>(), controls: new Map<string, Reference[]>() };
  function add(group: Map<string, Reference[]>, ids: Set<string>, item: Reference) {
    for (const id of ids) {
      if (!group.has(id)) group.set(id, []);
      group.get(id)!.push(item);
    }
  }
  for (const { id, name, definition } of items) {
    if (!definition) continue;
    const { calls, events, controls } = describeFlow(definition, t);
    const item = { id, name };
    add(index.calls, calls, item);
    add(index.events, events, item);
    add(index.controls, controls, item);
  }
  function lookup({ choice, id }: Entry) {
    if (choice.kind === "call") return index.calls.get(id);
    if (choice.kind === "event") return index.events.get(id);
    return index.controls.get(id);
  }
  return { lookup };
}

function useLibraryDetails() {
  const t = useT();
  // Keep the indexes for this visit, but don't fetch documents or schemas just to browse.
  const [inspected, setInspected] = useState(false);
  const [checkedAccess, setCheckedAccess] = useState(false);
  const flows = useLoaded(async () => inspected ? usageIndex(await api.flows(), t) : undefined, [inspected, t]);
  const examples = useLoaded(async () => inspected ? usageIndex((await api.discover()).templates, t) : undefined, [inspected, t]);
  const access = useLoaded(async () => checkedAccess
    ? new Map((await capabilityCatalog()).map(item => [item.id, item.requires.scopes])) : undefined, [checkedAccess]);
  // Subscribe before the first lookup. The channel resets once when a listener joins.
  useLiveEvents(["files.file.created", "files.file.saved", "files.file.changed", "files.file.deleted"], event => {
    const file = event.data as { kind?: string; fields?: string[] };
    if (event.type === "files.file.changed" && !file.fields?.some(field => field === "name" || field === "trashedAt")) return;
    if (file.kind === "flow" || event.type === "files.file.deleted") void flows.reload();
  }, flows.reload);
  function inspect(entry: Entry) {
    setInspected(true);
    if (flows.error) void flows.reload();
    if (examples.error) void examples.reload();
    if (entry.choice.kind === "call") {
      setCheckedAccess(true);
      if (access.error) void access.reload();
    }
  }
  return { inspect, flows, examples, access };
}

export function CapabilityLibrary() {
  const t = useT();
  const loaded = useLoaded(() => Promise.all([api.functions(), api.starters()]), []);
  const [selected, setSelected] = useState<Entry>();
  const details = useLibraryDetails();
  function choose(entry: Entry) {
    details.inspect(entry);
    setSelected(entry);
  }
  return <main>
    <h1>{t("flows.catalog.title")}</h1>
    {loaded.error ? <p role="alert">{errorText(loaded.error)}</p> : !loaded.value ? <LoadingBar label={t("flows.loading")}/> :
      <CapabilityPicker library functions={loaded.value[0]} starters={loaded.value[1]} onChoose={choose}/>}
    {selected && <Details key={selected.id} entry={selected} data={details} onClose={() => setSelected(undefined)}/>}
  </main>;
}

function Details({ entry, data, onClose }: { entry: Entry; data: ReturnType<typeof useLibraryDetails>; onClose(): void }) {
  const t = useT();
  const { access } = data;
  const flows = data.flows.value?.lookup(entry) ?? [];
  const examples = data.examples.value?.lookup(entry) ?? [];
  const { choice, label, hint, id, type } = entry;
  const fn = choice.kind === "call" ? choice.fn : undefined;
  const event = choice.kind === "event" ? choice.starter : undefined;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const recent = useShortcuts("recent");
  const create = async () => {
    setBusy(true);
    try {
      let definition = emptyFlow(label);
      if (choice.kind === "event") definition.schedule = { on: { one: { with: { type: id } } } };
      else {
        const { name, task } = taskFor(definition, choice, t);
        definition = insertTask(definition, "/do", 0, name, task).document;
      }
      const flow = await api.create(definition, label);
      recent.update(id);
      open(`#/flows/f/${flow.id}`);
    } catch (error) { setProblem(errorText(error)); setBusy(false); }
  };
  return <Modal className="fl-io-modal fl-capability" labelledBy="fl-capability-title" onClose={onClose}>
    <div className="fl-add-head">
      <h2 id="fl-capability-title">{label}</h2>
      <button type="button" className="fl-icon-button" aria-label={t("flows.add.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <div>{[entry.app, t(types[type]), fn && t(`flows.add.effect.${fn.effect}`)].filter(Boolean).join(" · ")}</div>
    <p>{fn ? actionDescription(fn) : event?.description ?? hint}</p>
    {fn && <div>{t("flows.catalog.access", { scopes: access.value?.get(id)?.join(", ") || t("flows.catalog.accessCheck") })}</div>}
    {fn && Boolean(access.error) && <p role="alert">{errorText(access.error)}</p>}
    <details>
      <summary>{t("flows.panel.technicalDetails")}</summary>
      <code>{id}</code>
      {fn && <><h3>{t("flows.panel.inputs")}</h3><pre>{JSON.stringify(fn.input, null, 2)}</pre></>}
      {(event || fn) && <><h3>{t("flows.panel.availableOutputs")}</h3><pre>{JSON.stringify(event?.data ?? fn?.output, null, 2)}</pre></>}
    </details>
    {data.examples.error ? <p role="alert">{errorText(data.examples.error)}</p> : !!examples.length &&
      <div><h3>{t("flows.catalog.examples")}</h3>
        <ul>{examples.map(template => <li key={template.id}>{translateText(`flows.template.${template.id}.name`, template.name)}</li>)}</ul>
      </div>}
    {data.flows.error ? <p role="alert">{errorText(data.flows.error)}</p> : !data.flows.value ? <LoadingBar label={t("flows.loading")}/> :
      <div><h3>{t("flows.catalog.used", { count: flows.length })}</h3>
        {flows.map(flow => <a key={flow.id} href={`#/flows/f/${flow.id}`}>{flow.name}</a>)}
      </div>}
    {problem && <p role="alert">{problem}</p>}
    {fn && fn.availability.state !== "ready" && <p role="note">{availabilityHint(fn, t, hint)}</p>}
    <button type="button" className="fl-button" disabled={busy || fn && fn.availability.state !== "ready"} onClick={create}>{t("flows.catalog.create")}</button>
  </Modal>;
}
