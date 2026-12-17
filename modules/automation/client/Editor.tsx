import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FlowDocument, FlowFinding, FlowFunction, FlowRunView, FlowStarter, FlowView } from "@open-workspace/automation-contracts";
import {
  checkIfTask, exportAs, insertTask, listFilterTask, listenTask, loopTask, tryTask, waitTask, moveTask, readFlow, removeTask, replaceTask, requiresOrganizationReview, slotOf, taskAt, uniqueName, walk, type FlowNode, type Slot,
} from "@open-workspace/automation-contracts/tree";
import type { DataSyncSchemaView, NodeUpgradeNotice } from "@open-workspace/automation-contracts/data-sync";
import { isAiStep } from "@open-workspace/automation-contracts/ai";
import { needsPersonalActivation } from "@open-workspace/automation-contracts/chat";
import { decisionSteps, waitUntilStep } from "@open-workspace/automation-contracts/durable";
import { INCOMING_WEBHOOK_STARTER_KEY } from "@open-workspace/automation-contracts/incoming-webhooks";
import { AGENT_STEP, startsOnAgent } from "@open-workspace/automation-contracts/judgment";
import { useSession } from "@open-workspace/client-core/account";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDateTime, formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { ArrowLeft, Bell, CircleAlert, CircleCheck, Clock3, Download, FlaskConical, GitBranch, Hand, History, Maximize, Repeat, Search, ShieldCheck, Trash2, X, Undo2, Redo2, ZoomIn, ZoomOut } from "@open-workspace/client-core/ui/icons";
import { api, finished, useAutomationAdminPrivileges, useLoaded, usePolling } from "./api";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { moduleLabel } from "./FlowMarks";
import { actionDescription, actionHint, availabilityHint, diagnostic, inputChoices, inputOption, inputText, type InputSchema } from "./labels";
import { driveLabel, driveTarget } from "./drive-fields";
import { Chart, STARTER, stepName, stepTitle } from "./Chart";
import { RunSummary, StepDetail, stepsByPointer } from "./Run";
import { OrganizationApprovals } from "./OrganizationApprovals";
import { Activity } from "./Home";
import { StepPanel } from "./StepPanel";

/*
 * The flowchart editor (FLW-011, FLW-012, FLW-020 to FLW-022; decision 0034). The starter at the top, the steps below
 * it as cards drawn from the definition, a panel on the right for the selected card, the checks as they are fixed,
 * test runs and versions. Every change is saved as a new draft against the revision it was made from and checked
 * again; what runs changes only when a checked revision is turned on.
 */

type Side = "activity" | "step" | "checks" | "test" | "versions";

export function FlowEditor({ id, back, me }: { id: string; back: string; me?: string }) {
  const t = useT();
  const locale = useLocale();
  const principal = useSession()?.principal;
  const { canManageFlows } = useAutomationAdminPrivileges();
  const administrator = principal?.kind === "person" && !principal.via && canManageFlows;
  const [approvals, setApprovals] = useState(false);
  const [exporting, setExporting] = useState(false);
  const loaded = useLoaded(() => Promise.all([api.flow(id), api.functions(), api.starters()]), [id]);
  const [flow, setFlow] = useState<FlowView>();
  const [definition, setDefinition] = useState<FlowDocument>();
  const [reported, setFindings] = useState<FlowFinding[]>();
  const [status, setStatus] = useState<"saved" | "saving" | "checking" | "failed">("saved");
  const [problem, setProblem] = useState("");
  const [selected, setSelected] = useState<string>(STARTER);
  const [side, setSide] = useState<Side>("step");
  const [adding, setAdding] = useState<Slot>();
  const [zoom, setZoom] = useState(100);
  const [name, setName] = useState("");
  const [runId, setRunId] = useState<string>();
  const revision = useRef(0);
  const generation = useRef(0);
  const [verified, setVerified] = useState<number>();
  const queue = useRef(Promise.resolve());
  const canvas = useRef<HTMLDivElement>(null);
  const drawn = useRef(false);
  const history = useRef<{ undo: FlowDocument[]; redo: FlowDocument[] }>({ undo: [], redo: [] });
  const insertionButton = useRef<HTMLElement | null>(null);

  const functions = useMemo(() => new Map((loaded.value?.[1] ?? []).map((fn) => [fn.name, fn])), [loaded.value]);
  const test = useLoaded(() => runId ? api.getRun(runId) : Promise.resolve(undefined as FlowRunView | undefined), [runId]);
  usePolling(Boolean(test.value && !finished(test.value.state) && test.value.state !== "waiting"), test.reload);
  const starters = loaded.value?.[2] ?? [];
  const hasSchemaDrift = Boolean(flow?.paused?.reason?.includes("paused_schema_drift"));
  const schemas = useLoaded(() => hasSchemaDrift ? api.dataSyncSchemas(id).then((r) => r.schemas, () => [] as DataSyncSchemaView[]) : Promise.resolve([] as DataSyncSchemaView[]), [id, hasSchemaDrift]);
  const [acknowledging, setAcknowledging] = useState(false);

  const upgradeNodeVersion = (notice: NodeUpgradeNotice) => {
    if (!definition) return;
    const found = taskAt(definition, notice.pointer);
    if (!found) return;
    const currentWith = ((found.task as { with?: Record<string, unknown> }).with ?? {});
    const nextTask = { ...found.task, with: { ...currentWith, nodeVersion: notice.latestVersion } } as Parameters<typeof replaceTask>[2];
    change(replaceTask(definition, notice.pointer, nextTask));
  };

  const acceptSchemaDrift = async (stepKey: string) => {
    setAcknowledging(true);
    setProblem("");
    try {
      await api.acknowledgeSchemaDrift({ flowId: id, stepKey, resume: true });
      const refreshed = await api.flow(id);
      setFlow(refreshed);
      await schemas.reload();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setAcknowledging(false);
    }
  };

  const check = useCallback(async (at: number, edit: number) => {
    if (generation.current !== edit) return;
    setStatus("checking");
    const started = performance.now();
    try {
      const { findings: found } = await api.verify(id, at);
      if (generation.current === edit && revision.current === at) { setFindings(found); setVerified(edit); setStatus("saved"); }
      performance.measure("ow-flows-verify", { start: started, end: performance.now() });
    } catch (error) {
      if (generation.current === edit) { setStatus("failed"); setProblem(errorText(error)); }
    }
  }, [id]);

  useEffect(() => {
    const [view] = loaded.value ?? [];
    if (!view || drawn.current) return;
    drawn.current = true;
    performance.mark("ow-flows-chart-start");
    setFlow(view); setDefinition(view.definition); setName(view.name);
    revision.current = view.draftRevision;
    void check(view.draftRevision, generation.current);
  }, [loaded.value, check]);
  useEffect(() => {
    if (!definition || !performance.getEntriesByName("ow-flows-chart-start").length || performance.getEntriesByName("ow-flows-chart").length) return;
    // How long the chart took to draw, from the definition to the cards on the screen (FLW-050).
    requestAnimationFrame(() => performance.measure("ow-flows-chart", "ow-flows-chart-start"));
  }, [definition]);

  /** Keeps a change as a draft against the revision it was made from, then checks the new revision. */
  const save = (next: FlowDocument) => {
    const edit = ++generation.current;
    setDefinition(next);
    setFindings(undefined);
    setStatus("saving");
    queue.current = queue.current.then(async () => {
      try {
        const saved = await api.save(id, revision.current, next);
        revision.current = saved.draftRevision;
        setFlow(saved);
        if (generation.current === edit) setProblem("");
        await check(saved.draftRevision, edit);
      } catch (error) {
        if (generation.current !== edit) return;
        setStatus("failed");
        setProblem(error instanceof CapabilityRefusal && error.code === "conflict" ? t("flows.editor.changedElsewhere") : errorText(error));
      }
    });
  };

  if (loaded.error) return <div className="fl-editor"><p className="fl-error" role="alert">{errorText(loaded.error)}</p><a className="fl-text-button" href={back}>{t("flows.editor.back")}</a></div>;
  if (!flow || !definition) return <div className="fl-editor"><p className="fl-loading" role="status">{t("flows.loading")}</p></div>;
  const editable = Boolean(flow.canEdit);
  const nodes = readFlow(definition);
  const all = [...walk(nodes)];
  const node = all.find((each) => each.pointer === selected);
  const organizationReview = requiresOrganizationReview(definition);
  const findings = reported?.map((finding) => {
    if (finding.code === "business_scope") return { ...finding, message: t("flows.checks.businessScope"), fix: t("flows.checks.restoreScope") };
    if (finding.code === "no_steps") return { ...finding, message: t("flows.checks.noSteps"), fix: t("flows.checks.addStep") };
    if (finding.code === "expression_invalid" || finding.code === "variable_unavailable") {
      const message = diagnostic(finding.code === "expression_invalid" ? "flows.checks.expression" : "flows.checks.unavailableVariable", finding.message, t);
      return { ...finding, message, fix: diagnostic("flows.checks.reselectVariable", finding.fix, t) };
    }
    if (finding.code === "skills_unavailable") return { ...finding, message: t("flows.skills.unavailable"), fix: t("flows.skills.remove") };
    if (finding.code === "skill_off") {
      const step = all.find(each => each.pointer === finding.pointer?.split("/with/")[0]);
      const message = step && finding.skillName
        ? t("flows.skills.checkNamed", { step: step.name, name: finding.skillName })
        : t("flows.skills.checkMissing");
      return { ...finding, message, fix: t("flows.skills.reselect") };
    }
    if (finding.code === "acts_outside" || finding.code === "cannot_undo") {
      const step = all.find(each => each.pointer === finding.pointer);
      if (step?.kind !== "call") return finding;
      const action = stepName(step.function, t);
      const message = t(finding.code === "acts_outside" ? "flows.checks.external" : "flows.checks.destructive", { action });
      return { ...finding, message, fix: t("flows.checks.testConfirm") };
    }
    if (!finding.pointer || !["input_missing", "input_invalid", "input_unknown", "type_mismatch"].includes(finding.code)) return finding;
    const [pointer, key] = finding.pointer.split("/with/");
    const step = all.find(each => each.pointer === pointer);
    if (!key || step?.kind !== "call") return finding;
    const [capability] = step.function.split(":");
    const path = `${capability}.${key}`;
    const target = driveTarget(capability, key);
    const field = target ? driveLabel(target, key, t) : inputText(path, "label", key);
    const action = stepName(step.function, t);
    if (finding.code === "input_unknown") {
      return { ...finding, message: t("flows.checks.unknownInput", { action, field: key }), fix: t("flows.checks.removeInput", { field: key }) };
    }
    if (finding.code === "type_mismatch") {
      return { ...finding, message: t("flows.checks.inputMismatch", { field }), fix: t("flows.checks.changeVariable") };
    }
    if (finding.code === "input_invalid") {
      const properties = functions.get(step.function)?.input.properties as Record<string, InputSchema> | undefined;
      const choices = inputChoices(properties?.[key])?.map(option => inputOption(path, option, t));
      const fix = choices && choices.length <= 10
        ? t("flows.checks.choiceInput", { field, choices: choices.join(" · ") })
        : t("flows.checks.changeInput", { field });
      return { ...finding, message: t("flows.checks.invalidInput", { field }), fix };
    }
    return { ...finding, message: t("flows.checks.missingInput", { action, field }), fix: target ? t("flows.drive.fix") : t("flows.checks.fillInput", { field }) };
  });
  const errors = (findings ?? []).filter((finding) => finding.severity === "error");

  const change = (next: FlowDocument) => {
    history.current.undo.push(definition);
    history.current.redo = [];
    save(next);
  };
  const restore = (direction: "undo" | "redo") => {
    if (!editable) return;
    const previous = history.current[direction].pop();
    if (!previous) return;
    history.current[direction === "undo" ? "redo" : "undo"].push(definition);
    setSelected(STARTER);
    setSide("step");
    setAdding(undefined);
    save(previous);
  };
  const showSide = (next: Side) => { setAdding(undefined); setSide(next); };
  const openPicker = (slot: Slot) => {
    insertionButton.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAdding(slot);
  };
  const closePicker = () => {
    setAdding(undefined);
    insertionButton.current?.focus();
  };

  const insert = (slot: Slot, made: { name: string; task: Parameters<typeof insertTask>[4] }[]) => {
    let next = definition;
    let pointer = "";
    for (const [offset, entry] of made.entries()) ({ document: next, pointer } = insertTask(next, slot.sequence, slot.index + offset, entry.name, entry.task));
    setAdding(undefined);
    change(next);
    setSelected(made.length > 1 ? (taskAt(next, `${slot.sequence}/${slot.index}/${made[0].name}`) ? `${slot.sequence}/${slot.index}/${made[0].name}` : pointer) : pointer);
    setSide("step");
    requestAnimationFrame(() => canvas.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true }));
  };
  const callTask = (fn: FlowFunction, base: string) => {
    const taskName = uniqueName(definition, base);
    return { name: taskName, task: { call: fn.name, with: {}, export: exportAs(taskName) } };
  };
  const choose = (choice: Choice) => {
    if (!adding) return;
    if (choice.kind === "wait") return insert(adding, [waitTask(definition)]);
    if (choice.kind === "filter") return insert(adding, [listFilterTask(definition)]);
    if (choice.kind === "listen") return insert(adding, [listenTask(definition, "")]);
    if (choice.kind === "try") return insert(adding, [tryTask(definition)]);
    if (choice.kind === "call") return insert(adding, [callTask(choice.fn, choice.fn.id.split(".").slice(1).join(" "))]);
    if (choice.kind === "loop") { const loop = loopTask(definition); return insert(adding, [loop]); }
    if (choice.kind === "checkIf") { const block = checkIfTask(definition, { yes: t("flows.panel.yesPath"), no: t("flows.panel.otherwisePath") }); return insert(adding, [block]); }

  };
  const move = (pointer: string, slot: Slot) => {
    const moved = moveTask(definition, pointer, slot.sequence, slot.index);
    if (moved.document === definition) return;
    change(moved.document);
    setSelected(moved.pointer);
  };
  const remove = (pointer: string) => {
    change(removeTask(definition, pointer));
    setSelected(STARTER);
    showSide("step");
  };
  const shift = (pointer: string, offset: -1 | 1) => {
    const slot = slotOf(pointer);
    const target = slot.index + (offset > 0 ? 2 : -1);
    if (target < 0) return;
    move(pointer, { sequence: slot.sequence, index: target });
  };
  const canRun = status === "saved" && verified === generation.current && errors.length === 0;
  const turn = async () => {
    if (!flow.enabled && !canRun) return;
    if (!flow.enabled && (organizationReview || flow.service)) { if (administrator) setApprovals(true); return; }
    const edit = generation.current;
    const at = revision.current;
    setProblem("");
    try {
      const next = flow.enabled ? await api.turnOff(id) : await api.turnOn(id, at);
      setFlow(next);
    } catch (error) {
      setProblem(errorText(error));
      if (!flow.enabled) await check(at, edit);
      setSide("checks");
    }
  };
  const rename = async () => {
    if (!name.trim() || name === flow.name) { setName(flow.name); return; }
    try { await api.rename(id, name.trim()); setFlow((current) => current && { ...current, name: name.trim() }); } catch (error) { setProblem(errorText(error)); setName(flow.name); }
  };
  const changeZoom = (step: number) => setZoom(value => Math.max(30, Math.min(150, value + step)));
  const fit = () => {
    const box = canvas.current;
    const layer = box?.querySelector<HTMLElement>(".fl-zoomed");
    const chart = layer?.querySelector<HTMLElement>(".fl-root");
    if (!box || !layer || !chart) return;
    // The sticky toolbar reserves space above the chart even when the canvas is scrolled.
    const width = box.clientWidth - 32;
    const height = box.clientHeight - layer.offsetTop - 16;
    const scale = Math.min(1, width / (chart.scrollWidth || 1), height / (chart.scrollHeight || 1));
    // A narrow canvas can need a smaller overview than the manual zoom controls allow.
    setZoom(Math.max(1, Math.floor(scale * 100)));
    const center = (layer.offsetWidth - box.clientWidth) / 2;
    box.scrollTo({ top: 0, left: getComputedStyle(box).direction === "rtl" ? -center : center });
  };
  const statusText = status === "saving" ? t("flows.editor.saving") : status === "checking" ? t("flows.editor.checking") : status === "failed" ? t("flows.editor.notSaved")
    : errors.length ? t("flows.editor.problems", { count: String(errors.length) }) : t("flows.editor.checksPass");

  return <div className="fl-editor" onKeyDown={(event) => {
    if (!editable || (!event.metaKey && !event.ctrlKey) || event.altKey || event.nativeEvent.isComposing ||
      (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
    const key = event.key.toLowerCase();
    if (key === "z" || key === "y") {
      event.preventDefault();
      restore(key === "y" || event.shiftKey ? "redo" : "undo");
    }
  }}>
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    {flow.newerVersionAvailable && flow.nodeUpgrades && flow.nodeUpgrades.length > 0 && <div className="fl-ds-banner" role="status">
      <div className="fl-ds-banner-list">
        {flow.nodeUpgrades.map((notice) => <div key={`${notice.pointer}:${notice.nodeId}`} className="fl-ds-banner-row">
          <span>{t("flows.datasync.newerVersionBanner", { name: notice.nodeName, pinned: String(notice.pinnedVersion), latest: String(notice.latestVersion) })}</span>
          {editable && <button type="button" className="fl-button" onClick={() => upgradeNodeVersion(notice)}>{t("flows.datasync.upgradeVersion", { latest: String(notice.latestVersion) })}</button>}
        </div>)}
      </div>
    </div>}
    {hasSchemaDrift && <div className="fl-ds-banner fl-ds-banner-drift" role="alert">
      <div className="fl-ds-banner-list">
        <strong>{t("flows.datasync.schemaDriftTitle")}</strong>
        {(schemas.value ?? []).filter((entry) => entry.drift).map((entry) => <div key={entry.stepKey} className="fl-ds-banner-row">
          <span>
            {entry.drift!.missing.length > 0 && `${t("flows.datasync.driftMissing", { cols: entry.drift!.missing.join(", ") })} `}
            {entry.drift!.added.length > 0 && `${t("flows.datasync.driftAdded", { cols: entry.drift!.added.join(", ") })} `}
            {entry.drift!.typeChanges.length > 0 && t("flows.datasync.driftTypes", { cols: entry.drift!.typeChanges.map((c) => `${c.column}: ${c.expected}→${c.actual}`).join(", ") })}
          </span>
          {editable && <button type="button" className="fl-button primary" disabled={acknowledging} onClick={() => void acceptSchemaDrift(entry.stepKey)}>
            {t("flows.datasync.acceptSchemaResume")}
          </button>}
        </div>)}
        {(schemas.value ?? []).filter((entry) => entry.drift).length === 0 && <span>{flow.paused?.reason}</span>}
      </div>
    </div>}
    {!editable && <p className="fl-note" role="note">{t("flows.editor.readOnly", { name: flow.owner.name })}
      <button type="button" className="fl-text-button" onClick={() => api.create(definition, t("flows.editor.copyName", { name: flow.name })).then((copy) => { location.hash = `#/flows/f/${copy.id}`; }, (error: unknown) => setProblem(errorText(error)))}>{t("flows.editor.copy")}</button></p>}
    <div className="fl-editor-body">
      <div className="fl-editor-work">
        <header className="fl-editor-bar">
          <a className="fl-back" href={back} aria-label={t("flows.editor.back")} title={t("flows.editor.back")}><ArrowLeft size={20}/></a>
          <input className="fl-name" aria-label={t("flows.editor.name")} value={name} readOnly={!editable} onChange={(event) => setName(event.target.value)} onBlur={rename}
            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}/>
          <span className={`fl-status ${errors.length ? "invalid" : ""}`} role="status">{errors.length ? <CircleAlert size={18}/> : <CircleCheck size={18}/>}{statusText}</span>
          {flow.paused && <span className="fl-paused" role="note">{t("flows.editor.paused", { reason: flow.paused.reason })}</span>}
          <div className="fl-edit-tools" role="group" aria-label={t("flows.editor.tools")}>
            <button type="button" className="fl-icon-button" title={t("flows.editor.undo")} aria-label={t("flows.editor.undo")} disabled={!editable || !history.current.undo.length} onClick={() => restore("undo")}><Undo2 size={20}/></button>
            <button type="button" className="fl-icon-button" title={t("flows.editor.redo")} aria-label={t("flows.editor.redo")} disabled={!editable || !history.current.redo.length} onClick={() => restore("redo")}><Redo2 size={20}/></button>
            <button type="button" className={`fl-tab ${side === "activity" ? "on" : ""}`} aria-label={t("flows.nav.activity")} title={t("flows.nav.activity")} onClick={() => showSide("activity")}><Clock3 size={18}/></button>
            <button type="button" className={`fl-tab ${side === "checks" ? "on" : ""}`} title={t("flows.editor.checks")} aria-label={t("flows.editor.checks")} onClick={() => showSide("checks")}><CircleAlert size={18}/></button>
            <button type="button" className={`fl-tab ${side === "versions" ? "on" : ""}`} title={t("flows.editor.versions")} aria-label={t("flows.editor.versions")} onClick={() => showSide("versions")}><History size={18}/></button>
            <button type="button" className="fl-tab" title={t("flows.export.button")} aria-label={t("flows.export.button")} onClick={() => setExporting(true)}><Download size={18}/></button>
            {administrator && editable && (flow.enabled ? flow.service : !organizationReview && !needsPersonalActivation(definition)) &&
              <button type="button" className="fl-tab" disabled={!flow.enabled && !canRun} title={t(flow.enabled ? "flows.orgApprovals.title" : "flows.orgApprovals.organization")} aria-label={t(flow.enabled ? "flows.orgApprovals.title" : "flows.orgApprovals.organization")} onClick={() => setApprovals(true)}><ShieldCheck size={18}/></button>}
            {editable && <button type="button" className="fl-icon-button" aria-label={t("flows.editor.trash")} title={t("flows.editor.trash")}
              onClick={() => api.remove(id).then(() => { location.hash = "#/flows/mine"; }, (error: unknown) => setProblem(errorText(error)))}><Trash2 size={20}/></button>}
          </div>
        </header>
        <div className="fl-canvas" ref={canvas}>
          <div className="fl-zoom" role="toolbar" aria-label={t("flows.editor.zoom")}>
            <IconButton icon={ZoomOut} label={t("flows.editor.zoomOut")} disabled={zoom <= 30} onClick={() => changeZoom(-10)}/>
            <span className="fl-zoom-value" aria-live="polite">{zoom}%</span>
            <IconButton icon={ZoomIn} label={t("flows.editor.zoomIn")} disabled={zoom >= 150} onClick={() => changeZoom(10)}/>
            <span role="separator" aria-orientation="vertical"/>
            <IconButton icon={Maximize} label={t("flows.editor.fit")} onClick={fit}/>
          </div>
          <div className="fl-zoomed" style={zoom === 100 ? undefined : { transform: `scale(${zoom / 100})` }}>
            <Chart definition={definition} functions={functions} starters={starters} findings={findings} selected={side === "test" || side === "step" ? selected : undefined}
              onSelect={(pointer) => { setSelected(pointer); if (side !== "test") showSide("step"); }}
              onRemove={editable && side !== "test" ? remove : undefined} onInsert={editable && side !== "test" ? openPicker : undefined} onMove={editable && side !== "test" ? (pointer, slot) => move(pointer, slot) : undefined}
              steps={side === "test" && test.value ? stepsByPointer(test.value) : undefined} ended={Boolean(test.value && finished(test.value.state))}/>
          </div>
        </div>
        <div className="fl-run-controls">
          <button type="button" className={`fl-tab ${side === "test" ? "on" : ""}`} disabled={!editable} onClick={() => showSide(side === "test" ? "step" : "test")}><FlaskConical size={18}/>{t("flows.editor.test")}</button>
          <button type="button" role="switch" aria-checked={flow.enabled} className="fl-button primary" disabled={!editable || ((organizationReview || flow.service) && !administrator) || (!flow.enabled && !canRun)} onClick={turn}>
            {flow.enabled ? t("flows.editor.turnOff") : t("flows.editor.turnOn")}</button>
        </div>
      </div>
      <aside className="fl-side" aria-label={t(adding ? "flows.add.title" : side === "activity" ? "flows.nav.activity" : `flows.editor.side.${side}`)}>
        {adding ? <AddStep key={adding.sequence + adding.index} functions={loaded.value?.[1] ?? []} onClose={closePicker} onChoose={choose}/> : <>
          {side === "step" && <StepPanel file={id} definition={definition} node={node} selected={selected} functions={functions} starters={starters} findings={findings ?? []} editable={editable} activeSchedule={flow.enabled ? flow.schedule : undefined}
            onChange={change} onRemove={remove} onMove={shift} onPlace={move}/>}
          {side === "step" && selected === STARTER && startsOnAgent(definition) && <Judgments id={id} locale={locale}/>}
          {side === "activity" && <div className="fl-panel"><h2>{t("flows.nav.activity")}</h2><Activity compact onlyFlow={id}/></div>}
          {side === "checks" && <Checks findings={findings} nodes={all} onPick={(pointer) => { setSelected(pointer); setSide("step"); }}/>}
          {side === "versions" && <Versions id={id} flow={flow} revision={revision.current} locale={locale}/>}
          {side === "test" && <TestRun flow={flow} definition={definition} revision={revision.current} starters={starters} run={test.value} reload={() => void test.reload()}
            onRun={(started) => { setRunId(started); setSelected(STARTER); }} selected={selected} me={me} canRun={canRun}/>}
        </>}
      </aside>
    </div>
    {administrator && editable && approvals && <OrganizationApprovals flow={flow} revision={revision.current} onChange={setFlow} onClose={() => setApprovals(false)}/>}
    {exporting && <ExportModal id={id} revision={revision.current} name={flow.name} onClose={() => setExporting(false)}/>}
  </div>;
}

/** Exports the current draft revision as an Open Workflow DSL 1.0 YAML or JSON document (FLW-015, FLW-BP-001). */
function ExportModal({ id, revision, name, onClose }: { id: string; revision: number; name: string; onClose(): void }) {
  const t = useT();
  const [format, setFormat] = useState<"yaml" | "json">("yaml");
  const [copied, setCopied] = useState(false);
  const exported = useLoaded(() => api.exportFlow(id, format, revision), [id, format, revision]);
  const copy = async () => {
    if (!exported.value) return;
    await navigator.clipboard?.writeText(exported.value.content).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const download = () => {
    if (!exported.value) return;
    const blob = new Blob([exported.value.content], { type: exported.value.mediaType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow";
    link.href = url;
    link.download = `${slug}.${format}`;
    link.click();
    URL.revokeObjectURL(url);
  };
  return <Modal className="fl-io-modal" labelledBy="fl-export-title" onClose={onClose}>
    <div className="fl-add-head">
      <h2 id="fl-export-title">{t("flows.export.title")}</h2>
      <button type="button" className="fl-icon-button" aria-label={t("flows.add.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <p className="fl-panel-lead">{t("flows.export.lead")}</p>
    <div className="fl-io-formats" role="group" aria-label={t("flows.export.format")}>
      <button type="button" className={`fl-button ${format === "yaml" ? "primary" : ""}`} onClick={() => setFormat("yaml")}>{t("flows.export.yaml")}</button>
      <button type="button" className={`fl-button ${format === "json" ? "primary" : ""}`} onClick={() => setFormat("json")}>{t("flows.export.json")}</button>
    </div>
    {Boolean(exported.error) && <p className="fl-error" role="alert">{errorText(exported.error)}</p>}
    {!exported.value && !exported.error && <p className="fl-loading" role="status">{t("flows.loading")}</p>}
    {exported.value && <textarea className="fl-io-code" aria-label={t("flows.export.content")} readOnly rows={14} value={exported.value.content}/>}
    <div className="fl-describe-actions">
      <button type="button" className="fl-button" onClick={onClose}>{t("flows.cancel")}</button>
      <button type="button" className="fl-button" disabled={!exported.value} onClick={copy}>{copied ? t("flows.export.copied") : t("flows.export.copy")}</button>
      <button type="button" className="fl-button primary" disabled={!exported.value} onClick={download}><Download size={16}/>{t("flows.export.download")}</button>
    </div>
  </Modal>;
}

/** What the owner's agent decided each time it was asked, with its reasons and the run it started (WA4, WSA-027). */
function Judgments({ id, locale }: { id: string; locale: string }) {
  const t = useT();
  const judged = useLoaded(() => api.judgments(id), [id]);
  return <section className="fl-panel-form fl-judgments" aria-labelledby={`${id}-judgments`}>
    <h2 id={`${id}-judgments`}>{t("flows.judgments.title")}</h2>
    {!judged.value?.length && <p className="fl-panel-lead" role="status">{t("flows.judgments.none")}</p>}
    {Boolean(judged.value?.length) && <ol className="fl-judgment-list">
      {judged.value!.map((entry) => <li key={entry.id} className="fl-judgment" data-decision={entry.decision}>
        <span className="fl-judgment-head"><strong>{t(`flows.judgments.decision.${entry.decision}`)}</strong> · {formatWhen(entry.at, locale)}</span>
        {entry.reasons && <span className="fl-field-hint">{entry.reasons}</span>}
        {entry.startAt !== undefined && <span className="fl-field-hint">{t("flows.judgments.startAt", { at: formatWhen(entry.startAt, locale) })}</span>}
        {entry.sources.length > 0 && <span className="fl-field-hint">{t("flows.judgments.sources", { count: String(entry.sources.length) })}</span>}
      </li>)}
    </ol>}
  </section>;
}

/** The checks, each naming its card and how to fix it (FLW-020). */
function Checks({ findings, nodes, onPick }: { findings?: FlowFinding[]; nodes: FlowNode[]; onPick(pointer: string): void }) {
  const t = useT();
  if (!findings) return <p className="fl-panel-empty" role="status">{t("flows.editor.checking")}</p>;
  if (!findings.length) return <div className="fl-panel-form"><h2>{t("flows.editor.checks")}</h2><p className="fl-panel-lead">{t("flows.checks.none")}</p></div>;
  const cardOf = (pointer?: string) => pointer ? [...nodes].sort((left, right) => right.pointer.length - left.pointer.length).find((node) => pointer === node.pointer || pointer.startsWith(`${node.pointer}/`)) : undefined;
  return <div className="fl-panel-form">
    <h2>{t("flows.editor.checks")}</h2>
    <ul className="fl-findings">
      {findings.map((finding, index) => {
        const card = cardOf(finding.pointer);
        return <li key={index} className={finding.severity}>
          <span className="fl-finding-kind">{t(`flows.checks.${finding.severity}`)}</span>
          <p>{finding.message}</p><p className="fl-field-hint">{finding.fix}</p>
          {(card || finding.pointer?.startsWith("/schedule") || finding.pointer?.startsWith(`/document/metadata/${INCOMING_WEBHOOK_STARTER_KEY}`) || finding.pointer === "/input" || finding.pointer?.startsWith("/input/")) && <button type="button" className="fl-text-button" onClick={() => onPick(card?.pointer ?? STARTER)}>{t("flows.checks.goTo", { name: card?.name ?? t("flows.chart.starter") })}</button>}
        </li>;
      })}
    </ul>
  </div>;
}

function Versions({ id, flow, revision, locale }: { id: string; flow: FlowView; revision: number; locale: string }) {
  const t = useT();
  const versions = useLoaded(() => api.revisions(id), [id, revision, flow.enabled, flow.activeRevision]);
  return <div className="fl-panel-form">
    <h2>{t("flows.editor.versions")}</h2>
    <p className="fl-panel-lead">{t("flows.versions.lead")}</p>
    <ul className="fl-versions">
      {(versions.value ?? []).map((entry) => <li key={entry.revision} className={entry.active ? "active" : ""}>
        <span>{formatWhen(entry.savedAt, locale)}</span>
        {entry.by && <span>{entry.by.name}</span>}
        {entry.active && <span className="fl-badge done">{t("flows.versions.runs")}</span>}
        {entry.revision === revision && <span className="fl-badge">{t("flows.versions.draft")}</span>}
        {entry.verified && !entry.active && <span className="fl-badge">{t("flows.versions.verified")}</span>}
      </li>)}
    </ul>
  </div>;
}

/** What a + point adds: a step of a module, or one of the engine's own. */
type Choice = { kind: "call"; fn: FlowFunction } | { kind: "checkIf" | "loop" | "filter" | "wait" | "listen" | "try" };

/** Chooses what is added at a + point: a Check if, a loop, a wait, a failure path, an approval, or any step a module offers to flows. */
function AddStep({ functions, onClose, onChoose }: {
  functions: FlowFunction[]; onClose(): void;
  onChoose(choice: Choice): void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => { search.current?.focus(); }, []);
  const words = query.trim().toLowerCase();
  const matches = (text: string) => !words || text.toLowerCase().includes(words);
  // The steps that ask a model have a section and names of their own. One whose feature the organization turned off is
  // not offered at all (FLW-016); one that only lacks a model is shown with the reason.
  const ai = functions.filter((fn) => isAiStep(fn.id) && fn.availability.state !== "not_enabled" && matches(`${stepName(fn.name, t)} ${actionHint(fn, t)} ${fn.id}`));
  // Asking for approval is the engine's own step, offered beside Check if and the loop (F3).
  const approval = functions.find((fn) => fn.id === decisionSteps.ask.id);
  const until = functions.find((fn) => fn.id === waitUntilStep.id);
  const logic = ([
    { kind: "checkIf", label: "flows.step.checkIf", line: "flows.add.checkIfLine", Icon: GitBranch },
    { kind: "loop", label: "flows.step.forEach", line: "flows.add.loopLine", Icon: Repeat },
    { kind: "filter", label: "flows.step.filter", line: "flows.add.filterLine", Icon: GitBranch },
    { kind: "wait", label: "flows.step.wait", line: "flows.add.waitLine", Icon: Clock3 },
    { kind: "listen", label: "flows.step.listen", line: "flows.add.listenLine", Icon: Bell },
    { kind: "try", label: "flows.step.try", line: "flows.add.tryLine", Icon: ShieldCheck },
  ] as const).filter(({ label, line }) => matches(`${t(label)} ${t(line)}`));
  const special = [
    ...(approval ? [{ fn: approval, label: "flows.step.ask", line: "flows.add.askLine", Icon: Hand }] : []),
    ...(until ? [{ fn: until, label: "flows.step.waitUntil", line: "flows.add.waitUntilLine", Icon: Clock3 }] : []),
  ].filter(({ fn, label, line }) => matches(`${fn.id} ${t(label)} ${t(line)}`));
  // Keep the former English names searchable, and resolve the catalog once per language change.
  const choices = useMemo(() => functions
    .filter((fn) => !isAiStep(fn.id) && fn.id !== decisionSteps.ask.id && fn.id !== waitUntilStep.id)
    .map((fn) => {
      const label = stepName(fn.name, t);
      const description = actionDescription(fn);
      const hint = actionHint(fn, t, description);
      const terms = [fn.id, stepTitle(fn.name), fn.description, description, label, hint].join(" ").toLowerCase();
      return { fn, label, hint, terms };
    }), [functions, t]);
  const modules = new Map<string, typeof choices>();
  for (const choice of choices) {
    if (!choice.terms.includes(words)) continue;
    const module = choice.fn.id.split(".")[0];
    const group = modules.get(module);
    if (group) group.push(choice);
    else modules.set(module, [choice]);
  }
  const option = (fn: FlowFunction, label: string, hint: string, icon?: ReactNode) => {
    const line = availabilityHint(fn, t, hint);
    return <button key={fn.name} type="button" className="fl-option" disabled={fn.availability.state !== "ready"}
      title={line} onClick={() => onChoose({ kind: "call", fn })}>
      <span className="fl-option-title">{icon}{label}</span>
      <span className="fl-option-line">{line.split(". ")[0]}</span>
    </button>;
  };
  return <div className="fl-add" role="dialog" aria-labelledby="fl-add-title" onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); }
  }}>
    <div className="fl-add-head">
      <h2 id="fl-add-title">{t("flows.add.title")}</h2>
      <button type="button" className="fl-icon-button" aria-label={t("flows.add.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <label className="fl-add-search"><Search size={18}/><input ref={search} type="search" aria-label={t("flows.add.search")} placeholder={t("flows.add.search")} value={query} onChange={(event) => setQuery(event.target.value)}/></label>
    <div className="fl-add-list">
      {ai.length > 0 && <section aria-label={t("flows.ai.group")}>
        <h3>{t("flows.ai.group")}</h3>
        {ai.map((fn) => option(fn, stepName(fn.name, t), actionHint(fn, t), <AgentEntryMark size={18}/>))}
      </section>}
      {(logic.length > 0 || special.length > 0) && <section aria-label={t("flows.add.logic")}>
        <h3>{t("flows.add.logic")}</h3>
        {logic.map(({ kind, label, line, Icon }) => <button key={kind} type="button" className="fl-option" onClick={() => onChoose({ kind })}>
          <span className="fl-option-title"><Icon size={18}/>{t(label)}</span><span className="fl-option-line">{t(line)}</span>
        </button>)}

        {special.map(({ fn, label, line, Icon }) => option(fn, t(label), t(line), <Icon size={18}/>))}
      </section>}
      {!ai.length && !logic.length && !special.length && !modules.size && <p role="status">{t("flows.add.noMatches")}</p>}
      {[...modules].map(([module, group]) => {
        const label = moduleLabel(module);
        return <section key={module} aria-label={label}>
          <h3>{label}</h3>
          {group.map(({ fn, label, hint }) =>
            option(fn, label, hint, fn.id === AGENT_STEP ? <AgentEntryMark size={18}/> : undefined))}
        </section>;
      })}
    </div>
  </div>;
}

/** A test run of the draft on chosen input, watched card by card on the chart (FLW-021). */
function TestRun({ flow, definition, revision, starters, run, reload, onRun, selected, me, canRun }: {
  flow: FlowView; definition: FlowDocument; revision: number; starters: FlowStarter[]; run?: FlowRunView; reload(): void;
  onRun(id: string): void; selected: string; me?: string; canRun: boolean;
}) {
  const t = useT();
  const type = (definition.schedule as { on?: { one?: { with?: { type?: string } } } } | undefined)?.on?.one?.with?.type;
  const events = useLoaded(signal => type ? api.recentEvents(type, signal) : Promise.resolve([]), [type]);
  const [picked, setPicked] = useState<string>("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const schema = definition.input?.schema?.document as { properties?: Record<string, { type?: string }>; required?: string[] } | undefined;
  const start = async () => {
    setProblem("");
    let input: unknown;
    if (type) {
      const event = (events.value ?? []).find((entry) => entry.id === picked);
      const data = starters.find((entry) => entry.type === type)?.data as { properties?: Record<string, { type?: string }> } | undefined;
      input = [event ?? { id: "sample", type, subject: "sample", data: Object.fromEntries(Object.entries(data?.properties ?? {}).map(([key, value]) => [key, value.type === "number" || value.type === "integer" ? 1 : value.type === "boolean" ? true : `sample ${key}`])) }];
    } else {
      const typed = (key: string, value: string) => schema?.properties?.[key]?.type === "number" || schema?.properties?.[key]?.type === "integer" ? Number(value) : schema?.properties?.[key]?.type === "boolean" ? value === "true" : value;
      input = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== "").map(([key, value]) => [key, typed(key, value)]));
    }
    try { onRun((await api.run({ id: flow.id, mode: "test", revision, input })).run); } catch (error) { setProblem(errorText(error)); }
  };
  const mine = Boolean(me && run?.actor?.id === me);
  const reached = run && selected !== STARTER && run.steps.some((step) => step.pointer === selected) ? selected
    : run?.steps.find((step) => step.state === "waiting" || step.state === "failed")?.pointer;
  return <div className="fl-panel-form fl-test">
    <h2>{t("flows.test.title")}</h2>
    <p className="fl-panel-lead">{t("flows.test.lead")}</p>
    {type ? <fieldset className="fl-test-input">
      <legend>{t("flows.test.event")}</legend>
      <label className="fl-radio"><input type="radio" name="fl-event" checked={picked === ""} onChange={() => setPicked("")}/>{t("flows.test.sample")}</label>
      {(events.value ?? []).map((event) => <label key={event.id} className="fl-radio"><input type="radio" name="fl-event" checked={picked === event.id} onChange={() => setPicked(event.id)}/>
        {String(event.data.subject ?? event.data.name ?? event.subject ?? event.id)} · {displayDateTime(event.time)}</label>)}
    </fieldset> : Object.keys(schema?.properties ?? {}).length > 0 ? <fieldset className="fl-test-input">
      <legend>{t("flows.test.values")}</legend>
      {Object.entries(schema?.properties ?? {}).map(([key]) => <div key={key} className="fl-field"><label htmlFor={`fl-test-${key}`}>{key}{schema?.required?.includes(key) ? " *" : ""}</label>
        <input id={`fl-test-${key}`} value={values[key] ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}/></div>)}
    </fieldset> : null}
    <button type="button" className="fl-button primary" disabled={!canRun} title={canRun ? undefined : t("flows.test.fixFirst")} onClick={start}><FlaskConical size={16}/>{t("flows.test.start")}</button>
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    {run && <>
      <RunSummary run={run} flow={flow} mine={mine} onChanged={reload}/>
      <p className="fl-field-hint">{t("flows.test.pick")}</p>
      {reached && <StepDetail run={run} pointer={reached} mine={mine} onChanged={reload}/>}
    </>}
  </div>;
}
