import { ownMentionCapabilities, ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { createHash } from "node:crypto";
import { flowMessage, type FlowMessage, type FlowMessagePreview, type FlowMessageResult } from "@open-workspace/chat-contracts";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import { chatFlowSource, type RecipientRef } from "@open-workspace/core/recipient";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ChatTargets, ChatTargetUse } from "@open-workspace/server-core/chat-targets";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { chatForwarding } from "./forward.ts";
import type { Chat } from "./service.ts";

import type { forwardRuleDeliveries } from "./forward-rule-deliveries.ts";

interface Options {
  handover?: Pick<ReturnType<typeof forwardRuleDeliveries>, "flowAuthority" | "trackTarget">;
  activeFlow?(workspace: string, file: string): Promise<{ actor: string; personalActivation?: string } | undefined>;
  chat: Chat;
  isOn(workspace: string): Promise<boolean>;
  forward: Pick<ReturnType<typeof chatForwarding>, "resolve">;
  documents?: Documents;
  authorization?: Authorization;
  registry?: CapabilityRegistry;
  targets(): ChatTargets | undefined;
}
const missing = () => new WorkspaceError("not_found", "This flow is unavailable.");
const refused = () => new WorkspaceError("forbidden", "This flow or recipient no longer permits the message.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function targetKind(recipient: RecipientRef) {
  if (recipient.kind === "conversation") return "chat.conversation";
  if (recipient.kind === "member" || recipient.kind === "me" && !recipient.target) return "organization.member";
  return "chat.target";
}
function chatSource(event?: { type: string; subject?: string }) {
  if (!event || !chatFlowSource(event.type)) return undefined;
  if (!event.subject) throw refused();
  return event.subject;
}
type Destination = FlowMessageResult["destinations"][number];

export function flowMessages({ chat, activeFlow, isOn, documents, authorization, registry, forward, targets, handover }: Options) {
  async function personal(context: ExecutionContext, file: string) {
    const view = await documents?.metadata?.(callerOf(context), file);
    if (view?.kind !== "flow") throw missing();
    if (!view.mine || view.driveId || context.actor.kind !== "person" || !authorization) return false;
    const access = await authorization.access(context, { workspace: context.workspace, type: "drive.file", id: file });
    return access.owner === context.actor.id && access.grants.every(({ subject }) => subject.kind === "user" && subject.id === access.owner);
  }

  async function plan(context: ExecutionContext, file: string, input: FlowMessage, from?: string, event?: string) {
    const standing = event ? await handover?.flowAuthority(context.workspace, file, from, event, context.actor.id) : undefined;
    const mine = await personal(context, file);
    const source = from ? await chat.within(context, from) : undefined;
    const use: ChatTargetUse = { purpose: "flow", ...(from && { from }) };
    const destinations: { shown: Destination; place?: Awaited<ReturnType<typeof forward.resolve>> }[] = [];
    for (const recipient of input.recipients) {
      let place: Awaited<ReturnType<typeof forward.resolve>> | undefined;
      try {
        const original = standing?.rule.recipients[0];
        const fixed = original && recipient.kind === "target" && original.kind === "target" && recipient.id === original.id;
        const purpose = fixed ? { ...use, ruleFlowTarget: { creator: standing!.rule.createdBy, target: original.id } } : use;
        place = await forward.resolve(context, recipient, purpose, Boolean(source?.conversation.encrypted));
        if (fixed && place.routingVersion !== standing?.routingVersion) place = undefined;
      } catch (error) {
        if (!isWorkspaceError(error) || !["not_found", "forbidden"].includes(error.code)) throw error;
      }
      // A member ID is fixed even if that person also happens to be running this flow.
      const self = recipient.kind === "me" || recipient.kind === "conversation" && place?.ref.kind === "me";
      const reason = source?.conversation.encrypted ? "encrypted" : self && !mine ? "sharedFlow" : !place ? "unavailable" : place.refusal ??
        (!input.text.trim() ? "empty" : (place.target ? !targets()?.fits?.(place.target, input.text) : input.text.length > MESSAGE_LIMIT) ? "textLimit" : undefined);
      if (!reason && destinations.some(entry => entry.place?.key === place?.key && !entry.shown.reason)) continue;
      destinations.push({ place, shown: { recipient, name: place?.name ?? "Unavailable", state: reason ? "unavailable" : "preview",
        text: reason ? "" : input.text, ...(reason && { reason }) } });
    }
    return { personal: mine, destinations };
  }

  async function authorizeMention(context: ExecutionContext, file: string, mention?: { target: string; event: string; activation: string }) {
    if (!mention) return;
    const result = await registry?.execute(ownMentionCapabilities.match.id, { target: mention.target, event: mention.event }, context) as { matched: boolean } | undefined;
    if (!result?.matched) throw refused();
    const active = await activeFlow?.(context.workspace, file);
    if (!active || active.actor !== context.actor.id || !mention.activation || active.personalActivation !== mention.activation) throw refused();
  }
  async function currentAuthority(context: ExecutionContext, file: string, input: FlowMessage, from?: string, event?: string) {
    if (!await isOn(context.workspace)) throw refused();
    await handover?.flowAuthority(context.workspace, file, from, event, context.actor.id);
    const role = (await chat.rolesOf(context.workspace, [context.actor.id])).get(context.actor.id);
    if (!role) throw refused();
    const current: ExecutionContext = { ...context, role, channel: "automation",
      flowStep: { file, ...(from && { event: { type: "chat.message.created", subject: from } }) } };
    if (current.delegation) {
      const check = await registry?.check(flowMessage.send.id, input, current);
      if (!check || check.refusal) throw refused();
    }
    return current;
  }

  async function allowFlow(context: ExecutionContext, target: string, use: ChatTargetUse, text: string) {
    const proof = use.flow;
    if (use.purpose !== "flow" || !proof) return false;
    try {
      if (use.ruleFlowTarget) {
        const rule = await handover?.flowAuthority(context.workspace, proof.file, use.from, proof.event, context.actor.id);
        const original = rule?.rule.recipients[0];
        if (!rule || !original || original.kind !== "target" || original.id !== target || rule.rule.createdBy !== use.ruleFlowTarget.creator || use.ruleFlowTarget.target !== target) return false;
      }
      const input = { text, recipients: [proof.recipient] };
      const current = await currentAuthority(context, proof.file, input, use.from, proof.event);
      if (current.role === "guest") return false;
      const { destinations } = await plan(current, proof.file, input, use.from, proof.event);
      const entry = destinations[0];
      if (entry.shown.reason || entry.place?.target?.id !== target || entry.place.routingVersion !== proof.routingVersion) return false;
      await authorizeMention(context, proof.file, proof.mention);
      return true;
    } catch (error) {
      if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "precondition_failed"].includes(error.code)) return false;
      throw error;
    }
  }

  async function send(input: FlowMessage, context: ExecutionContext): Promise<FlowMessageResult> {
    const step = context.flowStep;
    if (context.channel !== "automation" || !step || !context.idempotencyKey) throw new WorkspaceError("unsupported", "Send message is a step of a saved flow.");
    const source = step.event?.type === ownMentionReceived;
    const mention = source && step.event?.mentionTarget && step.event.personalActivation && context.causationId
      ? { target: step.event.mentionTarget, event: context.causationId, activation: step.event.personalActivation } : undefined;
    if (source && !mention) throw refused();
    const from = chatSource(step.event);
    const event = step.event?.type === "chat.forwardrule.message" ? context.causationId : undefined;
    const standing = await handover?.flowAuthority(context.workspace, step.file, from, event, context.actor.id);
    const { destinations, personal: mine } = await plan(context, step.file, input, from, event);
    if (context.preview) return { personal: mine, destinations: destinations.map(entry => entry.shown) };
    if (destinations.some(entry => entry.shown.reason)) throw refused();
    const result: Destination[] = [];
    for (const { shown, place } of destinations) {
      if (!place) throw refused();
      const key = digest([context.workspace, context.actor.id, step.file, context.idempotencyKey, place.key]);
      const authorize = async () => {
        const current = await currentAuthority(context, step.file, input, from, event);
        const check = (await plan(current, step.file, { recipients: [shown.recipient], text: input.text }, from, event)).destinations[0];
        if (check.shown.reason || check.place?.key !== place.key || check.place?.routingVersion !== place.routingVersion) throw refused();
        await authorizeMention(context, step.file, mention);
      };
      await authorize();
      if (place.target) {
        if (!place.routingVersion) throw refused();
        const [queued] = await targets()?.send(context, [place.target.id], input.text, {
          purpose: "flow", from, delivery: key, flow: { file: step.file, recipient: shown.recipient, routingVersion: place.routingVersion, ...(event && { event }), ...(mention && { mention }) },
          ...(standing?.rule.recipients[0].kind === "target" && standing.rule.recipients[0].id === place.target.id && { ruleFlowTarget: { creator: standing.rule.createdBy, target: place.target.id } }),
        }) ?? [];
        if (!queued) throw refused();
        await handover?.trackTarget(context.workspace, step.file, event, queued.task);
        result.push({ ...shown, state: "queued", task: queued.task });
      } else {
        let room: string;
        if (place.ref.kind === "me") room = (await chat.self(context)).id;
        else if (place.ref.kind === "member") room = (await chat.create(context, { kind: "direct", people: [place.ref.id] })).id;
        else if (place.ref.kind === "conversation") room = place.ref.id;
        else throw refused();
        const message = await chat.send(context, { conversation: room, text: input.text, id: standing ? "rule-flow-" + key.slice(0, 54) : "flow-" + key.slice(0, 59) }, undefined, authorize);
        result.push({ ...shown, state: "sent", message: message.id });
      }
    }
    return { personal: mine, destinations: result };
  }
  const preview: Capability<FlowMessagePreview> = { definition: flowMessage.preview, async run(input, context) {
    const answer = await plan(context, input.flow, input, input.from);
    return { personal: answer.personal, destinations: answer.destinations.map(entry => entry.shown) };
  } };
  const action: Capability<FlowMessage> = { definition: flowMessage.send, run: send,
    acts: input => flowMessage.send.acts.filter(act => input.recipients.some(recipient => targetKind(recipient) === act.resource)),
    async resources(input, context) {
    const step = context.flowStep;
    if (!step) return [];
    const source = chatSource(step.event);
    const file = { workspace: context.workspace, type: "drive.file", id: step.file };
    const { destinations } = await plan(context, step.file, input, source, step.event?.type === "chat.forwardrule.message" ? context.causationId : undefined);
    const resources = destinations.map(({ shown, place }) => {
      const ref = shown.recipient;
      const id = place?.target?.id ?? (ref.kind === "me" ? ref.target ?? context.actor.id : ref.id);
      return { workspace: context.workspace, type: targetKind(ref), id };
    });
    return { targets: [file, ...resources], uses: [{ resource: file, action: "read" }] };
  } };
  return { capabilities: [preview, action] as unknown as Capability[], allowFlow };
}
