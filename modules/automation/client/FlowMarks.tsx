import type { FlowDocument } from "@open-workspace/automation-contracts";
import { AI_STEP_PREFIX, isAiStep } from "@open-workspace/automation-contracts/ai";
import { decisionSteps, waitUntilStep } from "@open-workspace/automation-contracts/durable";
import { startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { AGENT_STEP, agentStarterOf } from "@open-workspace/automation-contracts/judgment";
import { listFilterOf, readFlow, walk, type FlowNode } from "@open-workspace/automation-contracts/tree";
import type { ComponentType } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { appById, appName, apps, type AppManifest } from "@open-workspace/client-core/apps";
import { capabilityLabel } from "@open-workspace/client-core/capabilities";
import { translate, useT } from "@open-workspace/client-core/i18n";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { Bell, Bolt, CircleAlert, Clock3, GitBranch, Globe, Hand, Play, Repeat, ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { eventName } from "./labels";

type Mark = { app: AppManifest } | { icon: ComponentType<{ size: number }>; label: string };
type Translate = ReturnType<typeof useT>;

export function appOfModule(module: string) {
  if (module === "files") return appById("drive");
  return appById(module) ?? apps().find((app) => app.service === module);
}

export function moduleLabel(module: string) {
  const app = appOfModule(module);
  if (app && module !== "office") return appName(app);
  const key = `flows.module.${module}`;
  const label = translate(key);
  return label === key ? module : label;
}

/** Office exposes several products from one service. A creation step can also choose its product in its input. */
function product(id: string, documentKind?: unknown) {
  const [module, resource] = id.split(".");
  if (module !== "office") return appOfModule(module);
  let kind: unknown = resource;
  if (resource === "document") kind = documentKind;
  if (resource === "range") kind = "sheet";
  if (resource === "presentation") kind = "slide";
  const app = typeof kind === "string" ? appById(kind) : undefined;
  return app?.service === "office" ? app : undefined;
}

export function callMark(name: string, input: Record<string, unknown>, t: Translate): Mark {
  const id = name.split(":")[0];
  if (isAiStep(id)) return { icon: AgentEntryMark, label: t(`flows.ai.${id.slice(AI_STEP_PREFIX.length)}`) };
  if (id === AGENT_STEP) return { icon: AgentEntryMark, label: t("flows.step.askMyAgent") };
  if (id === decisionSteps.ask.id) return { icon: Hand, label: t("flows.step.ask") };
  if (id === waitUntilStep.id) return { icon: Clock3, label: t("flows.step.waitUntil") };
  const app = product(id, input.kind);
  return app ? { app } : { icon: Bolt, label: capabilityLabel(t, id) };
}

export function starterMark(definition: FlowDocument, t: Translate): Mark {
  if (agentStarterOf(definition)) return { icon: AgentEntryMark, label: t("flows.starter.agent") };
  if (startsOnIncomingWebhook(definition)) return { icon: Globe, label: t("flows.starter.incomingWebhook") };
  const schedule = definition.schedule;
  if (!schedule) return { icon: Play, label: t("flows.starter.manual") };
  if (!schedule.on) return { icon: Clock3, label: t("flows.starter.schedule") };
  const filter = schedule.on.one?.with;
  const event = filter?.type;
  const data = filter?.data;
  const app = event && product(event, data && typeof data === "object" && "kind" in data ? data.kind : undefined);
  return app ? { app } : { icon: Bell, label: event ? eventName(event, t) : t("flows.chart.starter") };
}

export function nodeMark(node: FlowNode, t: Translate): Mark {
  switch (node.kind) {
    case "call": return callMark(node.function, (node.task as { with?: Record<string, unknown> }).with ?? {}, t);
    case "branch": return { icon: GitBranch, label: t("flows.step.checkIf") };
    case "group": return { icon: Repeat, label: node.name };
    case "loop": return { icon: Repeat, label: t("flows.step.forEach") };
    case "wait": return { icon: Clock3, label: t("flows.step.wait") };
    case "try": return { icon: ShieldCheck, label: t("flows.step.try") };
    case "listen": return { icon: Bell, label: t("flows.step.listen") };
    case "set": return listFilterOf(node.task) ? { icon: GitBranch, label: t("flows.step.filter") } : { icon: Play, label: t("flows.step.set") };
    case "raise": return { icon: CircleAlert, label: t("flows.step.raise") };
    case "unknown": return { icon: CircleAlert, label: node.name };
  }
}

export function MarkIcon({ mark, size }: { mark: Mark; size: number }) {
  return "app" in mark ? <ProductIcon kind={mark.app.id} size={size}/> : <mark.icon size={size}/>;
}

/** Studio shows the starter followed by actions, including repeated products and steps inside branches. */
export function FlowMarks({ definition, strip = false }: { definition: FlowDocument; strip?: boolean }) {
  const t = useT();
  const nodes = readFlow(definition);
  const marks = [starterMark(definition, t)];
  let count = 1;
  for (const node of walk(nodes)) {
    if (count < 4) marks.push(nodeMark(node, t));
    count++;
  }
  const names = marks.map((mark) => "app" in mark ? appName(mark.app) : mark.label);
  if (count > 4) names.push(t("flows.chart.moreSteps", { count: count - 4 }));
  const label = names.join(" · ");
  return <span role="img" aria-label={label} title={label} className={strip ? "fl-mark-strip" : "fl-mark-tile"}>
    {marks.map((mark, index) => <span aria-hidden="true" className="fl-mark-item" key={index}><MarkIcon mark={mark} size={strip ? 20 : 16}/></span>)}
    {strip && count > 4 && <span className="fl-mark-more" aria-hidden="true">+{count - 4}</span>}
  </span>;
}
