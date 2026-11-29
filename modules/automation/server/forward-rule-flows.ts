import { isDeepStrictEqual } from "node:util";
import { chatFlowSend } from "@open-workspace/core/recipient";
import { flowDslVersion, type FlowDocument } from "@open-workspace/automation-contracts";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { ForwardRuleFlows } from "@open-workspace/server-core/forward-rule-flows";
import type { DocumentFlows, Settings } from "./documents.ts";
import type { AutomationRepository } from "./repository.ts";
import type { startRunner } from "./runner.ts";

export function forwardingFlows(flows: DocumentFlows, documents: Documents, registry: CapabilityRegistry, settings: Settings,
  events: Events, repository: AutomationRepository, runner: Pick<ReturnType<typeof startRunner>, "starting">): ForwardRuleFlows {
  return {
    async prepare(context, input, reserve) {
      if (!await settings.allowed(context.workspace)) throw new WorkspaceError("forbidden", "This organization has turned off making flows.");
      const definition: FlowDocument = {
        document: { dsl: flowDslVersion, namespace: context.workspace, name: "forward-message", version: "1.0.0", title: input.name },
        schedule: { on: { one: { with: { type: "chat.forwardrule.message", data: { conversation: input.conversation, rule: input.rule, flow: input.flow } } } } },
        do: [
          { forward: { call: "chat.forwardrule.preview:1@default", with: { conversation: input.conversation, message: "${ $workflow.input[0].data.message }", recipient: input.recipient, example: "Example" }, export: { as: "${ $context + {forward: .} }" } } },
          { send: { call: `${chatFlowSend}:1@default`, with: { recipients: [input.recipient], text: "${ $context.forward.destinations[0].text }" } } },
        ],
      };
      if (input.enabledRevision === undefined) {
        const allowed = await registry.check("automation.flow.create", { definition, name: input.name }, context);
        if (allowed.refusal) throw new WorkspaceError("forbidden", allowed.refusal.message);
      }
      await reserve();
      if (!await documents.entry(context.workspace, input.flow)) {
        // Completing a committed activation uses only its already-created file, never a second creation under a background actor.
        if (input.enabledRevision !== undefined) throw new WorkspaceError("not_found", "The staged flow is unavailable.");
        try { await flows.create(definition, input.name, context, input.flow); }
        catch (error) { if (!isWorkspaceError(error) || error.code !== "conflict") throw error; }
      }
      const { flow, file } = await flows.editable(context, input.flow);
      if (flow.owner.id !== context.actor.id) throw new WorkspaceError("forbidden", "The staged flow belongs to another manager.");
      const view = await flows.view(context, flow, file);
      if (!isDeepStrictEqual(view.definition, definition) || view.enabled && (!input.enabled || view.activeRevision !== view.draftRevision || view.enabledBy?.id !== context.actor.id))
        throw new WorkspaceError("conflict", "The staged flow was edited before taking over this rule.");
      if (input.enabledRevision !== undefined && (!view.enabled || view.activeRevision !== input.enabledRevision))
        throw new WorkspaceError("conflict", "The manager changed the active Flow before the handover completed.");
      if (input.enabled && !view.enabled) {
        // Changing the durable principal of a Flow is reserved to the person's own session.
        if (context.channel === "mcp" || context.delegation || context.actor.kind !== "person") return "needsActivation";
        const { idempotencyKey: _parent, ...caller } = context;
        await registry.execute("automation.flow.turnon", { id: input.flow, revision: view.draftRevision }, caller);
      }
      return "ready";
    },
    async active(workspace, file, inRuleTransaction) {
      const read = () => repository.documentFlow(workspace, file, "share");
      const flow = await (inRuleTransaction && repository.withTransactionReads ? repository.withTransactionReads(read) : read());
      if (flow?.enabled && flow.activeRevision && flow.enabledBy && flow.enabledBy.kind !== "service")
        return { revision: flow.activeRevision, actor: flow.enabledBy.id, ...(flow.personalActivation && { personalActivation: flow.personalActivation }) };
    },
    async dispatch(workspace, flow, id) {
      const event = await events.get(id);
      if (!event || event.type !== "chat.forwardrule.message" || event.module !== "chat" || event.workspace !== workspace || (event.data as { flow?: string }).flow !== flow)
        throw new WorkspaceError("unavailable", "The forwarding receipt has not reached the workspace yet.");
      let run = await repository.documentRun(workspace, id);
      if (!run) { await runner.starting(event, false, flow); run = await repository.documentRun(workspace, id); }
      if (run && run.flow !== flow) throw new WorkspaceError("conflict", "That notification belongs to a different flow.");
      if (!run || run.state === "done") return "done";
      if (run.state === "failed" || run.state === "cancelled" || run.state === "suppressed") return "failed";
      return "waiting";
    },
  };
}
