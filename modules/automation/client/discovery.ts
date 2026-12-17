import type { FlowDocument, FlowFunction, FlowStarter } from "@open-workspace/automation-contracts";
import { chatMessageCreated } from "@open-workspace/automation-contracts/chat";
import { chatFlowSend } from "@open-workspace/core/recipient";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { isAiStep } from "@open-workspace/automation-contracts/ai";
import { decisionSteps, waitUntilStep } from "@open-workspace/automation-contracts/durable";
import { AGENT_STEP, startsOnAgent, watchedFilters } from "@open-workspace/automation-contracts/judgment";
import { startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import {
  checkIfTask, exportAs, listFilterOf, listFilterTask, listenTask, loopTask, readFlow, tryTask, uniqueName, waitTask, walk,
} from "@open-workspace/automation-contracts/tree";
import { isTimed, stepName, stepTitle } from "./Chart";
import { moduleLabel } from "./FlowMarks";
import { actionDescription, actionHint, eventName } from "./labels";

type Translate = (key: string) => string;
export const types = {
  event: "flows.catalog.event", query: "flows.catalog.query", action: "flows.catalog.action", ai: "flows.ai.group",
  logic: "flows.add.logic", data: "flows.catalog.data", human: "flows.catalog.human", wait: "flows.catalog.wait",
};
export type StepType = keyof typeof types;

export const controls = {
  checkIf: ["logic", "flows.step.checkIf", "flows.add.checkIfLine"],
  loop: ["logic", "flows.step.forEach", "flows.add.loopLine"],
  filter: ["data", "flows.step.filter", "flows.add.filterLine"],
  wait: ["wait", "flows.step.wait", "flows.add.waitLine"],
  listen: ["wait", "flows.step.listen", "flows.add.listenLine"],
  try: ["logic", "flows.step.try", "flows.add.tryLine"],
} as const;

export type Choice = { kind: "call"; fn: FlowFunction } | { kind: keyof typeof controls };
export type Capability = Choice | { kind: "event"; starter: FlowStarter };

export function taskFor(definition: FlowDocument, choice: Choice, t: Translate) {
  switch (choice.kind) {
    case "wait": return waitTask(definition);
    case "filter": return listFilterTask(definition);
    case "listen": return listenTask(definition, "");
    case "try": return tryTask(definition);
    case "loop": return loopTask(definition);
    case "checkIf": return checkIfTask(definition, { yes: t("flows.panel.yesPath"), no: t("flows.panel.otherwisePath") });
    case "call": {
      const name = uniqueName(definition, choice.fn.id.split(".").slice(1).join(" "));
      return { name, task: { call: choice.fn.name, with: {}, export: exportAs(name) } };
    }
  }
}

export const isIncomingMail = (capability?: string) => capability === "mail.message.arrived";

function aliasKey(capability: string) {
  if (capability === "mail.message.send") return "flows.catalog.sendMail";
  if (isIncomingMail(capability)) return "flows.catalog.receiveMail";
  if (capability === chatFlowSend) return "flows.catalog.sendChat";
  if (capability === chatMessageCreated) return "flows.catalog.receiveChat";
}

function searchAliases(id: string, t: Translate) {
  const key = aliasKey(id);
  return key ? t(key).toLowerCase().split("|") : [];
}

function commonChoice(capability: string) {
  return Boolean(aliasKey(capability)) || capability === "files.file.created" || capability === calendarOccurrenceDue.type ||
    capability === "office.document.create" || capability === "calendar.event.create";
}

export function callType(id: string, effect?: FlowFunction["effect"]): StepType {
  if (isAiStep(id) || id === AGENT_STEP) return "ai";
  if (id === decisionSteps.ask.id) return "human";
  if (id === waitUntilStep.id || id === "automation.connection.wait") return "wait";
  return effect === "none" ? "query" : "action";
}

export interface Entry {
  id: string;
  choice: Capability;
  type: StepType;
  app: string;
  group: string;
  label: string;
  hint: string;
  common: boolean;
  names: string[];
  terms: string;
}

export function catalog(functions: FlowFunction[] | undefined, starters: FlowStarter[], t: Translate) {
  const entries: Entry[] = [];
  const logic = t(types.logic);
  function add(choice: Capability, id: string, type: StepType, app: string, group: string, label: string, hint: string, extra = "") {
    const names = [label.toLowerCase(), id.toLowerCase(), ...searchAliases(id, t)];
    const terms = [...names, app, t(types[type]), hint, extra].join(" ").toLowerCase();
    const common = group === logic || type === "ai" || commonChoice(id);
    entries.push({ choice, id, type, app, group, label, hint, common, names, terms });
  }
  if (functions) {
    for (const kind of Object.keys(controls) as (keyof typeof controls)[]) {
      const [type, label, hint] = controls[kind];
      add({ kind }, kind, type, "", logic, t(label), t(hint));
    }
    for (const fn of functions) {
      if (isAiStep(fn.id) && fn.availability.state === "not_enabled") continue;
      const type = callType(fn.id, fn.effect);
      const app = moduleLabel(fn.id.split(".")[0]);
      const description = actionDescription(fn);
      let hint = actionHint(fn, t, description);
      let group = type === "ai" ? t(types.ai) : app;
      if (fn.id === decisionSteps.ask.id || fn.id === waitUntilStep.id) {
        group = logic;
        hint = t(fn.id === decisionSteps.ask.id ? "flows.add.askLine" : "flows.add.waitUntilLine");
      }
      add({ kind: "call", fn }, fn.id, type, app, group, stepName(fn.name, t), hint, [stepTitle(fn.name), fn.description, description].join(" "));
    }
  }
  for (const starter of starters) {
    const app = moduleLabel(starter.module);
    add({ kind: "event", starter }, starter.type, "event", app, app, eventName(starter.type, t, starter.description), t(types.event), starter.description);
  }
  return entries;
}

export function rank(entry: Entry, query: string) {
  if (!query) return 0;
  if (entry.names.includes(query)) return 1;
  if (entry.names.some(name => name.startsWith(query))) return 2;
  if (entry.names.some(name => name.includes(query))) return 3;
  if (entry.app.toLowerCase() === query) return 4;
  if (entry.terms.includes(query)) return 5;
  return query.split(/\s+/).every(word => entry.terms.includes(word)) ? 6 : -1;
}

export const starterKinds = {
  manual: "flows.starter.manual", schedule: "flows.starter.schedule", event: types.event,
  webhook: "flows.starter.incomingWebhook", agent: "flows.starter.agent",
};

export function starterKind(definition: FlowDocument) {
  if (startsOnAgent(definition)) return "agent";
  if (startsOnIncomingWebhook(definition)) return "webhook";
  if (isTimed(definition)) return "schedule";
  return definition.schedule?.on ? "event" : "manual";
}

/** Include nested calls and watched events even when the tile only shows the first four icons. */
export function describeFlow(definition: FlowDocument, t: Translate, effects?: Map<string, FlowFunction["effect"]>) {
  const starter = starterKind(definition);
  const apps = new Set<string>();
  const steps = new Set<StepType>();
  const usedControls = new Set<string>();
  const calls = new Set<string>();
  const events = new Set<string>();
  const terms = [t(starterKinds[starter])];
  function include(id: string) {
    const app = moduleLabel(id.split(".")[0]);
    apps.add(app);
    terms.push(id, app, ...searchAliases(id, t));
  }
  if (starter === "agent") {
    for (const filter of watchedFilters(definition)) if (typeof filter.type === "string") events.add(filter.type);
  } else if (definition.schedule?.on?.one?.with?.type) events.add(definition.schedule.on.one.with.type);
  for (const node of walk(readFlow(definition))) {
    if (node.kind === "call") {
      const id = node.function.split(":")[0];
      include(id);
      calls.add(id);
      steps.add(callType(id, effects?.get(id)));
      terms.push(stepName(node.function, t), stepTitle(node.function));
    } else if (node.kind === "listen" || node.kind === "wait") {
      usedControls.add(node.kind);
      steps.add("wait");
      terms.push(t(controls[node.kind][1]));
      if (node.kind === "listen" && node.event) events.add(node.event);
    } else if (node.kind === "set") {
      if (listFilterOf(node.task)) usedControls.add("filter");
      steps.add("data");
      terms.push(t(listFilterOf(node.task) ? "flows.step.filter" : "flows.step.set"));
    } else {
      usedControls.add(node.kind === "branch" ? "checkIf" : node.kind);
      steps.add("logic");
      if (node.kind === "branch" || node.kind === "loop" || node.kind === "try") terms.push(t(controls[node.kind === "branch" ? "checkIf" : node.kind][1]));
    }
  }
  for (const event of events) {
    include(event);
    terms.push(eventName(event, t));
  }
  return { starter, apps, steps, calls, events, controls: usedControls, terms: terms.join(" ").toLowerCase() };
}
