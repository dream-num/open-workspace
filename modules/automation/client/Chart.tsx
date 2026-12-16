import { chatFlowSend } from "@open-workspace/core/recipient";
import { useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { FlowDocument, FlowFinding, FlowFunction, FlowRunStep, FlowStarter } from "@open-workspace/automation-contracts";
import { connectionSteps } from "@open-workspace/automation-contracts/connections";
import { connectorCalls } from "@open-workspace/automation-contracts/connectors";
import { DATA_ADHOC_SQL_STEP, DATA_NODE_READ_STEP, DATA_NODE_WRITE_STEP, DATA_SYNC_STEP } from "@open-workspace/automation-contracts/data-sync";
import { AI_STEP_PREFIX, isAiStep } from "@open-workspace/automation-contracts/ai";
import { isExpression, piecesOf, type Reference } from "@open-workspace/automation-contracts/expression";
import { listFilterOf, readFlow, slotOf, walk, type FlowNode, type Slot } from "@open-workspace/automation-contracts/tree";
import { capabilityLabel } from "@open-workspace/client-core/capabilities";
import { appName } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { Popover } from "@open-workspace/client-core/shell";
import { ArrowDown, ArrowUp, Bell, EllipsisVertical, Trash2, ChevronDown, ChevronRight, CircleAlert, Clock3, GitBranch, GripVertical, Hand, Info, Play, Plus, Repeat, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { decisionSteps, durationParts, waitUntilStep } from "@open-workspace/automation-contracts/durable";
import { ADD_RECORD, tableSteps } from "@open-workspace/automation-contracts/tables";
import { agentSteps } from "@open-workspace/automation-contracts/agents";
import { INCOMING_WEBHOOK_STARTER_KEY, startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { AGENT_STEP, agentStarterOf } from "@open-workspace/automation-contracts/judgment";
import { displayProperties, eventName, inputChoices, inputOption, inputText, type InputSchema } from "./labels";
import { callMark, MarkIcon, moduleLabel, starterMark } from "./FlowMarks";
import { api, sharedSqlTargets, useLoaded } from "./api";
import { officeJobCapabilities } from "@open-workspace/core/office-jobs";
import { sheetFields } from "@open-workspace/automation-contracts/action-inputs";
import { driveAttachments, driveLabel, driveTarget } from "./drive-fields";

/*
 * The flowchart (FLW-011, decision 0034): drawn from the definition's tree, top to bottom, the starter first, each step
 * a card with its icon, its app and a line of what it does; a Check if's paths side by side, joining again below; a
 * loop's steps inside a frame. Nothing is placed by hand: the same definition is the same picture for everyone. It is
 * an ordered list of steps, with each path a list of its own, so a screen reader reads it in order (FLW-051).
 * Editing happens only at the + points between cards: a click asks what to add there, and a card dragged by its handle
 * onto one moves there (FLW-012). The drag follows the pointer, so a mouse, a pen and a finger drag alike.
 */

export interface ChartProps {
  definition: FlowDocument;
  functions: Map<string, FlowFunction>;
  starters: FlowStarter[];
  selected?: string;
  onSelect?(pointer: string): void;
  /** Where a step is added: shown as a + between cards when given. */
  onInsert?(slot: Slot): void;
  onRemove?(pointer: string): void;
  onMove?(pointer: string, slot: Slot): void;
  findings?: FlowFinding[];
  /** A run's steps, by pointer, to show each card's state. */
  steps?: Map<string, FlowRunStep[]>;
  /** The run has ended: a card it did not reach was skipped. */
  ended?: boolean;
}

/** A schedule's rule and the zone it is read in: the document's own, or the one it gets when it is turned on. */
export function scheduleLine(definition: FlowDocument, t: (id: string, params?: Record<string, string>) => string) {
  const schedule = definition.schedule as { cron?: string; every?: unknown; after?: unknown } | undefined;
  const rule = schedule?.every !== undefined ? t("flows.starter.every", { duration: durationText(schedule.every, t) })
    : schedule?.after !== undefined ? t("flows.starter.after", { duration: durationText(schedule.after, t) }) : schedule?.cron ?? "";
  const zone = (definition.document.metadata?.schedule as { timeZone?: unknown } | undefined)?.timeZone;
  return `${rule} · ${typeof zone === "string" ? zone : t("flows.starter.scheduleOwnZone")}`;
}

/** Whether a flow starts by a time: a cron expression, every so often, or some time after its last run (G4, F3). */
export const isTimed = (definition: FlowDocument) => {
  const schedule = definition.schedule as { cron?: unknown; every?: unknown; after?: unknown } | undefined;
  return typeof schedule?.cron === "string" || schedule?.every !== undefined || schedule?.after !== undefined;
};

/** A length of time in words: "1 day 2 h 30 min", from an ISO 8601 duration or the DSL's parts. */
export function durationText(value: unknown, t: (id: string, params?: Record<string, string>) => string) {
  const parts = durationParts(value);
  if (!parts) return typeof value === "string" ? value : JSON.stringify(value);
  const seconds = Math.round(parts.ms / 1000);
  const shown = [
    parts.days ? t("flows.duration.days", { count: String(parts.days) }) : "", Math.floor(seconds / 3600) ? t("flows.duration.hours", { count: String(Math.floor(seconds / 3600)) }) : "",
    Math.floor((seconds % 3600) / 60) ? t("flows.duration.minutes", { count: String(Math.floor((seconds % 3600) / 60)) }) : "", seconds % 60 ? t("flows.duration.seconds", { count: String(seconds % 60) }) : "",
  ].filter(Boolean);
  return shown.join(" ") || t("flows.duration.seconds", { count: "0" });
}

export const STARTER = "starter";

/** A step's words: The capability name with the verb first. */
export function stepTitle(fn: string) {
  const id = fn.split(":")[0];
  const parts = id.split(".");
  const verb = parts[parts.length - 1];
  if (!verb) return id;
  return `${verb[0].toUpperCase()}${verb.slice(1)} ${parts.slice(1, -1).join(" ")}`.trim();
}

/** A step's words for a person: an AI step by its own name (Extract, Decide), any other by its capability's. */
export function stepName(fn: string, t: (id: string) => string) {
  const id = fn.split(":")[0];
  if (id === chatFlowSend) return t("flows.chatMessage.send");
  if (id === decisionSteps.ask.id) return t("flows.step.ask");
  if (id === waitUntilStep.id) return t("flows.step.waitUntil");
  // The steps of tables and of agents (F4) by their own names.
  if (id === tableSteps.find.id) return t("flows.step.findRecords");
  if (id === ADD_RECORD) return t("flows.step.addRecord");
  if (id === agentSteps.send.id) return t("flows.step.sendToAgent");
  if (id === AGENT_STEP) return t("flows.step.askMyAgent");
  return isAiStep(id) ? t(`flows.ai.${id.slice(AI_STEP_PREFIX.length)}`) : capabilityLabel(t, id, { description: stepTitle(fn) });
}

/** A chip's words: "Extract › amount", "Starter › subject". */
export function chipLabel(reference: Reference, t: (id: string, params?: Record<string, string>) => string) {
  if (reference.variable === "context") {
    const [step, field] = reference.path;
    if (reference.path.length === 2 && field === "text") return t("flows.chip.stepText", { step: String(step) });
    return reference.path.join(" › ");
  }
  if (reference.variable === "workflow" && reference.path[0] === "input") {
    const rest = reference.path.slice(1).filter((part) => part !== 0 && part !== "data");
    return [t("flows.chip.starter"), ...rest].join(" › ");
  }
  return [reference.variable, ...reference.path].join(" › ");
}

/** A value as one line on a card: text as it is, a chip as its words in brackets. */
export function valueLine(value: unknown, t: (id: string, params?: Record<string, string>) => string, schema?: InputSchema, path?: string): string {
  if (path && inputChoices(schema)?.includes(value)) return inputOption(path, value, t);
  if (path && typeof value === "boolean") return t(value ? "flows.panel.yes" : "flows.panel.no");
  const pieces = piecesOf(value);
  if (pieces) return pieces.map((piece) => typeof piece === "string" ? piece : `[${chipLabel(piece, t)}]`).join("");
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    const items = schema?.items as InputSchema | undefined;
    const itemPath = path && items && !inputChoices(items) ? `${path}.item` : path;
    return value.map(item => valueLine(item, t, items, itemPath)).join(", ");
  }
  if (typeof value !== "object") return String(value);
  const properties = displayProperties(schema);
  return Object.entries(value).map(([key, item]) => {
    const declared = Object.hasOwn(properties, key) ? properties[key] : undefined;
    const extra = schema?.additionalProperties;
    const child = declared ?? (extra && typeof extra === "object" ? extra as InputSchema : undefined);
    const childPath = path && child ? `${path}.${declared ? key : "entry"}` : undefined;
    const label = declared ? inputText(childPath, "label", key) : key;
    return t("flows.panel.inputSummary", { label, value: valueLine(item, t, child, childPath) });
  }).join(", ");
}

const prefixOf = (pointer: string, of: string) => of === pointer || of.startsWith(`${pointer}/`);

/** Each finding on the deepest card it names. */
function findingsByCard(nodes: FlowNode[], findings: FlowFinding[]) {
  const pointers: string[] = [];
  const visit = (list: FlowNode[]) => {
    for (const node of list) {
      pointers.push(node.pointer);
      if (node.kind === "loop" || node.kind === "group") visit(node.body);
      if (node.kind === "try") { visit(node.body); visit(node.recovery); }
      if (node.kind === "branch") for (const path of node.paths) visit(path.steps);
    }
  };
  visit(nodes);
  pointers.sort((left, right) => right.length - left.length);
  const found = new Map<string, FlowFinding[]>();
  for (const finding of findings) {
    const at = finding.pointer === "/schedule" || finding.pointer?.startsWith("/schedule/") || finding.pointer?.startsWith("/document/metadata/schedule") || finding.pointer?.startsWith("/document/metadata/agentStarter") || finding.pointer?.startsWith(`/document/metadata/${INCOMING_WEBHOOK_STARTER_KEY}`) || finding.pointer === "/input" || finding.pointer?.startsWith("/input/") ? STARTER : finding.pointer && pointers.find((pointer) => prefixOf(pointer, finding.pointer!));
    const key = !nodes.length && finding.pointer === "/do" ? "/do" : at || STARTER;
    found.set(key, [...found.get(key) ?? [], finding]);
  }
  return found;
}

/** Keep workbook-local ids in the definition. The card can show the address without opening every workbook. */
function cardInputs(node: Extract<FlowNode, { kind: "call" }>) {
  const id = node.function.split(":")[0];
  const input = (node.task as { with?: Record<string, unknown> }).with ?? {};
  const sheet = sheetFields(id);
  return Object.entries(input).filter(([key, value]) => {
    if (id === officeJobCapabilities.submit.id) return key === "capability";
    if (!sheet || isExpression(value)) return true;
    if (sheet.record || sheet.removal) return !sheet.keys.includes(key);
    return key !== "sheetId";
  }).slice(0, 2).map(([key, value]) => {
    const attachments = key === "attachments" && driveAttachments(id, value);
    if (attachments) return { key, value: attachments.ids, target: "file" as const };
    return { key, value, target: driveTarget(id, key) };
  });
}

function connectionSource(id: string, key: string) {
  if (id === DATA_ADHOC_SQL_STEP && key === "connectionId") return "sql";
  if (id === DATA_NODE_READ_STEP || id === DATA_NODE_WRITE_STEP || id === DATA_SYNC_STEP) {
    if (key === "connectionId") return "personal";
    if (key === "nodeId") return "node";
  }
  if (key === "connection" && (id === connectionSteps.call.id || id === connectionSteps.wait.id)) return "service";
  if ((key === "connector" || key === "connection") && (id === connectorCalls.read.id || id === connectorCalls.write.id)) return "account";
}

/** Resolve names from the viewer's catalogs only. A flow can outlive its grant. */
function useConnectionNames(nodes: FlowNode[]) {
  const references = [...walk(nodes)].flatMap(node => node.kind !== "call" ? [] : cardInputs(node).flatMap(({ key, value }) => {
    const source = connectionSource(node.function.split(":")[0], key);
    return source && typeof value === "string" && !isExpression(value) ? [{ source, value }] : [];
  }));
  return useLoaded(async signal => {
    const names = new Map<string, string>();
    for (const source of new Set(references.map(ref => ref.source))) {
      if (source === "account") {
        for (const connector of (await api.connectorChoices(signal)).connectors) {
          names.set(source + connector.id, connector.name);
          for (const link of connector.organization) names.set(source + link.id, link.name);
          if (connector.connection) names.set(source + connector.connection.id, connector.connection.account || connector.name);
        }
      } else if (source === "sql") {
        const [personal, published] = await Promise.all([api.dataConnections("personal"), api.dataNodes()]);
        for (const entry of [...personal.connections, ...sharedSqlTargets(published.nodes)]) names.set(source + entry.id, entry.name);
      } else {
        const entries = source === "personal" ? (await api.dataConnections("personal")).connections
          : source === "node" ? (await api.dataNodes()).nodes : await api.usableConnections();
        for (const entry of entries) names.set(source + entry.id, entry.name);
      }
    }
    return names;
  }, [JSON.stringify(references)]);
}

export function Chart(props: ChartProps) {
  const t = useT();
  const nodes = readFlow(props.definition);
  const connections = useConnectionNames(nodes);
  // Resolve the visible file references in one request, including when a flow is reopened.
  const fileIds = [...walk(nodes)].flatMap(node => node.kind === "call" ? cardInputs(node)
    .flatMap(({ target, value }) => target ? (Array.isArray(value) ? value : [value]) : []) : [])
    .filter(id => typeof id === "string" && !isExpression(id));
  const names = useLoaded(async () => fileIds.length ? new Map((await api.folders()).map(file => [file.id, file.name])) : undefined, [JSON.stringify(fileIds)]);
  const findings = findingsByCard(nodes, props.findings ?? []);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [over, setOver] = useState<string>();
  const [dragging, setDragging] = useState<string>();
  const fold = (pointer: string) => setFolded((current) => { const next = new Set(current); if (next.has(pointer)) next.delete(pointer); else next.add(pointer); return next; });

  /** Drags a card by its handle: the + under the pointer is where it goes when let go. */
  const drag = (event: ReactPointerEvent, pointer: string) => {
    if (!props.onMove || event.button !== 0) return;
    event.preventDefault();
    setDragging(pointer);
    const target = (x: number, y: number) => (document.elementFromPoint(x, y)?.closest(".fl-plus") as HTMLElement | null)?.dataset.slot;
    const move = (moved: PointerEvent) => setOver(target(moved.clientX, moved.clientY));
    const up = (released: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const key = target(released.clientX, released.clientY);
      setOver(undefined);
      setDragging(undefined);
      if (!key) return;
      const at = key.lastIndexOf("#");
      props.onMove!(pointer, { sequence: key.slice(0, at), index: Number(key.slice(at + 1)) });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const plus = (slot: Slot, last = false) => {
    if (!props.onInsert) return null;
    const key = `${slot.sequence}#${slot.index}`;
    return <li role="none" key={`plus-${key}`} data-slot={key} className={`fl-plus ${last ? "last" : ""} ${over === key ? "over" : ""} ${dragging ? "dropping" : ""}`}>
      <button type="button" aria-label={t("flows.chart.add")} title={t("flows.chart.add")} onClick={() => props.onInsert!(slot)}><Plus size={16}/>{last && slot.sequence === "/do" && <span>{t("flows.add.title")}</span>}</button>
    </li>;
  };

  const state = (pointer: string): { label: string; className: string; count?: number } | undefined => {
    const runs = props.steps?.get(pointer);
    if (!runs?.length) return props.steps && props.ended ? { label: t("flows.state.skipped"), className: "skipped" } : undefined;
    const last = runs[runs.length - 1];
    const shown = last.state === "done" && last.preview ? "preview" : last.state === "waiting" && last.confirm ? "confirm" : last.state;
    return { label: t(`flows.state.${shown}`), className: shown, ...(runs.length > 1 ? { count: runs.length } : {}) };
  };

  const sequenceLengths = new Map<string, number>();
  const stepMenu = (node: FlowNode) => {
    if (!props.onMove || !props.onRemove) return null;
    const slot = slotOf(node.pointer);
    return <Popover className="fl-step-menu" label={t("flows.chart.manage")} icon={<EllipsisVertical size={18}/>}>
      <button type="button" disabled={!slot.index} onClick={() => props.onMove?.(node.pointer, { sequence: slot.sequence, index: slot.index - 1 })}><ArrowUp size={16}/>{t("flows.panel.moveUp")}</button>
      <button type="button" disabled={slot.index + 1 === sequenceLengths.get(slot.sequence)} onClick={() => props.onMove?.(node.pointer, { sequence: slot.sequence, index: slot.index + 2 })}><ArrowDown size={16}/>{t("flows.panel.moveDown")}</button>
      <button type="button" onClick={() => props.onRemove?.(node.pointer)}><Trash2 size={16}/>{t("flows.panel.remove")}</button>
    </Popover>;
  };
  const card = (node: FlowNode, icon: ReactNode, title: string, app: string | undefined, line: string) => {
    const problems = findings.get(node.pointer) ?? [];
    const errors = problems.filter((finding) => finding.severity === "error");
    const shown = state(node.pointer);
    return <div className={`fl-card ${props.selected === node.pointer ? "selected" : ""} ${errors.length ? "invalid" : problems.length ? "warned" : ""} ${shown ? `run ${shown.className}` : ""} ${dragging === node.pointer ? "dragging" : ""}`}>
      <button type="button" className="fl-card-main" aria-pressed={props.selected === node.pointer} onClick={() => props.onSelect?.(node.pointer)} data-pointer={node.pointer}>
        <span className="fl-card-icon" aria-hidden>{icon}</span>
        <span className="fl-card-text">
          <span className="fl-card-heading"><span className="fl-card-title">{title}</span>
            {app && <span className="fl-card-app">{app}</span>}
          </span>
          {line && <span className="fl-card-line">{line}</span>}
        </span>
        {shown && <span className={`fl-badge ${shown.className}`}>{shown.label}{shown.count ? ` ×${shown.count}` : ""}</span>}
        {errors.length > 0 && <span className="fl-card-problem" title={errors[0].message}><CircleAlert size={18}/><span className="sr-only">{errors[0].message}</span></span>}
        {!errors.length && problems.length > 0 && <span className="fl-card-warning" title={problems[0].message}><Info size={18}/><span className="sr-only">{problems[0].message}</span></span>}
      </button>
      {stepMenu(node)}
      {props.onMove && <span className="fl-grip" aria-hidden onPointerDown={(event) => drag(event, node.pointer)}><GripVertical size={16}/></span>}
      {errors.length > 0 && <p className="fl-card-finding" role="note">{errors[0].message} {errors[0].fix}</p>}
    </div>;
  };

  const callCard = (node: Extract<FlowNode, { kind: "call" }>) => {
    const fn = props.functions.get(node.function);
    const id = node.function.split(":")[0];
    const module = id.split(".")[0];
    const ai = isAiStep(id);
    if (id === decisionSteps.ask.id) {
      const asked = (node.task as { with?: { message?: unknown } }).with?.message;
      return card(node, <Hand size={20}/>, t("flows.step.ask"), undefined, valueLine(asked, t).slice(0, 120));
    }
    const input = (node.task as { with?: Record<string, unknown> }).with ?? {};
    const mark = callMark(id, input, t);
    const icon = <MarkIcon mark={mark} size={"app" in mark ? 24 : 20}/>;
    const properties = fn?.input.properties as Record<string, InputSchema> | undefined;
    const line = cardInputs(node).map(({ key, value, target }) => {
      if (id === officeJobCapabilities.submit.id && typeof value === "string" && !isExpression(value)) return stepName(value, t);
      const path = properties?.[key] && `${id}.${key}`;
      const label = target ? driveLabel(target, key, t) : inputText(path, "label", key);
      const source = connectionSource(id, key);
      if (source && typeof value === "string" && !isExpression(value)) {
        return connections.value?.get(source + value) ?? t("flows.connectors.unavailable");
      }
      const display = (item: unknown) => target && typeof item === "string" && !isExpression(item)
        ? names.value?.get(item) ?? t("flows.drive.reference") : valueLine(item, t, properties?.[key], path);
      const shown = target && Array.isArray(value) ? value.map(display).join(", ") : display(value);
      return t("flows.panel.inputSummary", { label, value: shown });
    }).join(" · ");
    return card(node, icon, stepName(fn?.name ?? node.function, t), ai ? t("flows.ai.group") : "app" in mark ? appName(mark.app) : moduleLabel(module), line.slice(0, 120));
  };

  const sequence = (list: FlowNode[], at: string): ReactNode[] => {
    sequenceLengths.set(at, list.length);
    return [
      ...list.flatMap((node, index) => [plus({ sequence: at, index }), <li key={node.pointer} className={`fl-node fl-${node.kind}`}>{draw(node)}</li>]),
      plus({ sequence: at, index: list.length }, true),
    ];
  };

  const draw = (node: FlowNode): ReactNode => {
    switch (node.kind) {
      case "call": return callCard(node);
      case "branch": {
        const open = !folded.has(node.pointer);
        const run = props.steps?.get(`${node.pointer}/do/0/${node.condition}`);
        const taken = run?.[run.length - 1]?.path;
        return <>
          <div className="fl-branch-head">
            {card(node, <GitBranch size={20}/>, t("flows.step.checkIf"), undefined, node.paths.filter((path) => path.when).map((path) => path.label).join(" · "))}
            <button type="button" className="fl-fold" aria-expanded={open} aria-label={t(open ? "flows.chart.fold" : "flows.chart.unfold")} title={t(open ? "flows.chart.fold" : "flows.chart.unfold")}
              onClick={() => fold(node.pointer)}>{open ? <ChevronDown size={18}/> : <ChevronRight size={18}/>}</button>
          </div>
          {open ? <div className="fl-paths" role="group" aria-label={t("flows.chart.paths")}>
            {node.paths.map((path) => <section key={path.name} className={`fl-path ${taken === path.name ? "taken" : taken ? "not-taken" : ""}`} aria-label={path.label}>
              <span className="fl-path-label">{path.label}</span>
              <ol className="fl-seq">{sequence(path.steps, path.sequence)}</ol>
            </section>)}
          </div> : <p className="fl-folded">{t("flows.chart.folded", { count: String(node.paths.reduce((sum, path) => sum + path.steps.length, 0)) })}</p>}
          <span className="fl-join" aria-hidden/>
        </>;
      }
      case "loop": {
        const over = valueLine(node.task.for.in, t);
        return <div className="fl-frame">
          {card(node, <Repeat size={20}/>, t("flows.step.forEach"), undefined, over)}
          <ol className="fl-seq">{sequence(node.body, node.sequence)}</ol>
        </div>;
      }
      case "group": return <div className="fl-frame">
        {card(node, <Repeat size={20}/>, node.name, undefined, "")}
        <ol className="fl-seq">{sequence(node.body, node.sequence)}</ol>
      </div>;
      case "wait": return card(node, <Clock3 size={20}/>, t("flows.step.wait"), undefined, t("flows.step.waitLine", { duration: durationText(node.task.wait, t) }));
      case "listen": {
        const starter = node.event ? props.starters.find((entry) => entry.type === node.event) : undefined;
        return card(node, <Bell size={20}/>, t("flows.step.listen"), undefined, node.event ? eventName(node.event, t, starter?.description) : "");
      }
      case "try": return <div className="fl-frame fl-try">
        {card(node, <ShieldCheck size={20}/>, t("flows.step.try"), undefined, t("flows.step.tryLine"))}
        <section className="fl-try-part" aria-label={t("flows.chart.tryBody")}>
          <span className="fl-path-label">{t("flows.chart.tryBody")}</span>
          <ol className="fl-seq">{sequence(node.body, node.sequence)}</ol>
        </section>
        <section className="fl-try-part catch" aria-label={t("flows.chart.catchBody")}>
          <span className="fl-path-label">{t("flows.chart.catchBody")}</span>
          <ol className="fl-seq">{sequence(node.recovery, node.handler)}</ol>
        </section>
      </div>;
      case "set": {
        const filter = listFilterOf(node.task);
        return filter ? card(node, <GitBranch size={20}/>, t("flows.step.filter"), undefined, valueLine(filter.list, t))
          : card(node, <Play size={20}/>, t("flows.step.set"), undefined, valueLine((node.task as { set: unknown }).set, t).slice(0, 120));
      }
      case "raise": return card(node, <CircleAlert size={20}/>, t("flows.step.raise"), undefined, "");
      case "unknown": return card(node, <CircleAlert size={20}/>, node.name, undefined, t("flows.chart.unknown", { kind: node.what }));
    }
  };

  const schedule = props.definition.schedule as { cron?: string; on?: { one?: { with?: Record<string, unknown> } } } | undefined;
  const timed = isTimed(props.definition);
  const type = schedule?.on?.one?.with?.type as string | undefined;
  const starter = type ? props.starters.find((entry) => entry.type === type) : undefined;
  const starterProblems = findings.get(STARTER) ?? [];
  const filter = Object.entries((schedule?.on?.one?.with?.data ?? {}) as Record<string, unknown>).map(([key, value]) => `${key} = ${String(value)}`).join(", ");
  const mark = starterMark(props.definition, t);
  // A flow on its owner's agent's judgment (WA4) says its condition, and how many kinds of change the agent watches.
  const judged = agentStarterOf(props.definition);
  const webhook = startsOnIncomingWebhook(props.definition);
  const watched = ((schedule?.on as { any?: unknown[] } | undefined)?.any ?? []).length;
  return <ol className="fl-seq fl-root" aria-label={t("flows.chart.steps")}>
    <li className="fl-node fl-starter">
      <span className="fl-chart-label">{t("flows.chart.starter")}</span>
      <div className={`fl-card starter ${props.selected === STARTER ? "selected" : ""} ${starterProblems.some((finding) => finding.severity === "error") ? "invalid" : ""}`}>
        <button type="button" className="fl-card-main" aria-pressed={props.selected === STARTER} onClick={() => props.onSelect?.(STARTER)} data-pointer={STARTER}>
          <span className="fl-card-icon" aria-hidden><MarkIcon mark={mark} size={"app" in mark ? 24 : 20}/></span>
          <span className="fl-card-text">
            <span className="fl-card-heading">
              <span className="fl-card-title">{judged ? t("flows.starter.agent") : webhook ? t("flows.starter.incomingWebhook") : timed ? t("flows.starter.schedule") : type ? eventName(type, t, starter?.description) : t("flows.starter.manual")}</span>
            </span>
            <span className="fl-card-line">{judged ? t("flows.starter.agentLine", { condition: judged.condition, count: String(watched) }) : webhook ? t("flows.starter.incomingWebhookLine") : timed ? scheduleLine(props.definition, t) : type ? ["app" in mark ? appName(mark.app) : "", filter].filter(Boolean).join(" · ") : t("flows.starter.manualLine")}</span>
          </span>
        </button>
        {starterProblems.filter((finding) => finding.severity === "error").slice(0, 1).map((finding) => <p key={finding.code} className="fl-card-finding" role="note">{finding.message} {finding.fix}</p>)}
      </div>
    </li>
    <li role="none" className="fl-chart-label">{t("flows.chart.actions")}</li>
    {nodes.length ? sequence(nodes, "/do") : <li className="fl-node fl-empty-step">
      <div className={`fl-card ${findings.has("/do") ? "invalid" : ""}`}>
        {props.onInsert
          ? <button type="button" className="fl-card-main" onClick={() => props.onInsert?.({ sequence: "/do", index: 0 })}>
            <span className="fl-card-icon" aria-hidden><Plus size={20}/></span>{t("flows.chart.chooseStep")}
          </button>
          : <span className="fl-card-main">{t("flows.chart.noSteps")}</span>}
        {findings.get("/do")?.map((finding) => <p className="fl-card-finding" role="note" key={finding.code}>{finding.message} {finding.fix}</p>)}
      </div>
    </li>}
  </ol>;
}
