import { announcementReviewStep } from "@open-workspace/automation-contracts/durable";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { firstFace, type OrganizationAgentProfile } from "@open-workspace/core/agent-face";
import { flowFunctionName, type FlowDocument } from "@open-workspace/automation-contracts";
import { aiSteps, type FlowPlan } from "@open-workspace/automation-contracts/ai";
import { isExpression } from "@open-workspace/automation-contracts/expression";
import { exportAs } from "@open-workspace/automation-contracts/tree";
import type { Events } from "@open-workspace/server-core/events";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { organizationGoalAddressed, type OrganizationGoalReceipt } from "@open-workspace/core/mention";
import type { ChatAnnouncements } from "@open-workspace/server-core/chat-posts";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { AutomationRepository, DocumentFlow } from "./repository.ts";


const material = "${ $workflow.input.goal }";
const text = "${ $context.draft.text }";
const boundaries = "Use only the employee's addressed message as the source. If it asks for something from a file, another message or another source that was not supplied, say you cannot read that source and ask for the necessary information. Never claim to have read it.";
const instructions = boundaries + " Draft a concise response for the space in the employee's language.";
const step = (id: string) => flowFunctionName({ id, version: 1 });
export const addressedGoalPlan: FlowPlan = {
  name: "Review a goal addressed to the organization agent",
  starter: { kind: "event", event: organizationGoalAddressed },
  steps: [
    { kind: "step", name: "draft", function: aiSteps.write.id, input: { instructions, material } },
    { kind: "step", name: "announcement", function: announcementReviewStep, input: { conversation: "", text } },
  ],
};
export function startsOnGoal(definition: FlowDocument) {
  return definition.schedule && "on" in definition.schedule && definition.schedule.on?.one?.with?.type === organizationGoalAddressed;
}

/** Accept only this draft and reviewed publication; a customizable general flow cannot receive employee messages. */
function goalSpace(definition: FlowDocument) {
  if (!startsOnGoal(definition)) return;
  const draft = definition.do[0]?.draft;
  const review = definition.do[1]?.announcement;
  if (!draft || !("call" in draft) || !review || !("call" in review)) return;
  const guidance = draft.with?.instructions;
  const conversation = review.with?.conversation;
  if (typeof guidance !== "string" || !guidance.startsWith(boundaries) || typeof conversation !== "string" || !conversation.trim() || isExpression(conversation)) return;
  const allowed = [
    { draft: { call: step(aiSteps.write.id), with: { instructions: guidance, material }, export: exportAs("draft") } },
    { announcement: { call: step(announcementReviewStep), with: { conversation, text }, export: exportAs("announcement") } },
  ];
  if (isDeepStrictEqual(definition.do, allowed) &&
      isDeepStrictEqual(definition.schedule, { on: { one: { with: { type: organizationGoalAddressed } } } })) return conversation;
}

export const goalRunId = (workspace: string, flow: string, service: string, receipt: OrganizationGoalReceipt) =>
  createHash("sha256").update(JSON.stringify([workspace, flow, service, organizationGoalAddressed, receipt.conversation, receipt.message])).digest("hex");

type CheckGoal = (context: ExecutionContext) => Promise<void>;
/** A queued model or Chat post can outlive the source, so its transport asks again on every attempt. */
export function sourceAuthorization(context: ExecutionContext, check?: CheckGoal) {
  if (context.flowStep?.event?.type === organizationGoalAddressed) return async () => {
    if (!check) throw new WorkspaceError("forbidden", "The original addressed goal is unavailable.");
    await check(context);
  };
}

export function addressedGoals(repository: AutomationRepository, events: Pick<Events, "get">, chat: () => ChatAnnouncements | undefined, accounts: ServiceAccounts | undefined, on: (workspace: string) => Promise<boolean>) {
  async function recipient(context: ExecutionContext, conversation: string) {
    const account = await accounts?.of(context.actor.id);
    if (context.actor.kind !== "service" || !account?.active || account.workspace !== context.workspace || !account.scopes?.includes("read")) return;
    try {
      const destination = await chat()?.destination(context, conversation);
      if (destination) return { destination, profile: account.agentProfile };
    } catch (error) {
      if (!isWorkspaceError(error) || !["forbidden", "not_found", "not_enabled"].includes(error.code)) throw error;
    }
  }
  async function publishable(context: ExecutionContext, definition: FlowDocument) {
    const space = goalSpace(definition);
    if (!space || !await recipient(context, space)) throw new WorkspaceError("precondition_failed", "Use the addressed goal template, set its internal space and authorize this service account there.");
  }
  async function bindings(workspace: string, conversation: string) {
    const candidates = new Map<string, DocumentFlow | undefined>();
    if (!await on(workspace)) return [];
    for (const flow of await repository.startingDocuments(workspace, organizationGoalAddressed)) {
      if (!flow.enabled || flow.enabledBy?.kind !== "service" || !flow.service?.reviewActivation || flow.activeRevision === undefined || !flow.personalActivation) continue;
      const revision = await repository.revision(workspace, flow.id, flow.activeRevision);
      if (revision?.verified && goalSpace(revision.definition) === conversation) {
        const id = flow.enabledBy.id;
        candidates.set(id, candidates.has(id) ? undefined : flow);
      }
    }
    const found: { id: string; name: string; flow: string; revision: number; service: string; profile?: OrganizationAgentProfile }[] = [];
    for (const [service, flow] of candidates) {
      if (!flow?.enabledBy || flow.activeRevision === undefined) continue;
      const context: ExecutionContext = { workspace, actor: { id: service, name: flow.enabledBy.name, kind: "service" }, channel: "automation", scopes: ["read", "write"], requestId: randomUUID() };
      const target = await recipient(context, conversation);
      if (!target) continue;
      const id = createHash("sha256").update(JSON.stringify([workspace, service, conversation, flow.id, flow.activeRevision, flow.personalActivation])).digest("hex");
      found.push({ id, name: target.destination.service, flow: flow.id, revision: flow.activeRevision, service, profile: target.profile });
    }
    const byName = new Map<string, (typeof found)[number] | undefined>();
    for (const entry of found) {
      const key = entry.name.trim().normalize("NFKC").toLowerCase();
      byName.set(key, byName.has(key) ? undefined : entry);
    }
    return [...byName.values()].filter(entry => entry !== undefined);
  }
  async function read(context: ExecutionContext, flow: string, revision: number, receipt: OrganizationGoalReceipt) {
    if (!receipt?.conversation || !receipt.message || !receipt.author || !receipt.address) return;
    const current = (await bindings(context.workspace, receipt.conversation)).find(binding => binding.id === receipt.address);
    if (current?.flow !== flow || current.revision !== revision || current.service !== context.actor.id) return;
    return chat()?.goal(context, receipt);
  }
  async function authorize(context: ExecutionContext) {
    const flow = context.flowStep?.file;
    const event = context.causationId && await events.get(context.causationId);
    if (flow && event && event.type === organizationGoalAddressed && event.workspace === context.workspace && event.module === "chat" && event.actorkind === "person") {
      const receipt = event.data as OrganizationGoalReceipt;
      if (receipt?.author === event.actorid && receipt.conversation === event.subject) {
        const id = goalRunId(context.workspace, flow, context.actor.id, receipt);
        const run = await repository.documentRun(context.workspace, id);
        const source = run?.input as { goal?: string } | undefined;
        if (run?.event === event.id && source?.goal && await read(context, flow, run.revision, receipt) === source.goal) return;
      }
    }
    throw new WorkspaceError("forbidden", "The original goal or its approved space agent is no longer available.");
  }
  return { publishable, read, authorize,
    async offers(workspace: string, conversation: string) {
      return (await bindings(workspace, conversation)).map(({ id, name, service, profile }) => ({ id, name, face: profile?.face ?? firstFace(service) }));
    },
    async resolve(workspace: string, conversation: string, address: string) {
      const binding = (await bindings(workspace, conversation)).find(entry => entry.id === address);
      if (binding) return { id: binding.service, name: binding.name, persona: binding.profile?.persona };
    },
    async home(workspace: string, conversation: string, service: string) {
      const binding = (await bindings(workspace, conversation)).find(entry => entry.service === service && entry.profile?.homeSpace === conversation);
      if (binding?.profile) return { address: binding.id, name: binding.name, face: binding.profile.face };
    },
  };
}
export type AddressedGoals = ReturnType<typeof addressedGoals>;
