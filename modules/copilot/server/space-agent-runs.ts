import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { knowledgeAnswerUse } from "@open-workspace/core/knowledge";
import { carryAppointment } from "@open-workspace/server-core/agent-delegations";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Skills as SkillsPort } from "@open-workspace/server-core/skills";
import type { SpaceAgentRuns } from "@open-workspace/server-core/space-agents";
import type { Work } from "./work.ts";

/*
 * The run of a space's agent (CA2; docs/design/agent-host.md, section 10), as Copilot does it for Chat through
 * SPACE_AGENT_RUNS. Chat marks the run's context with the appointment and Copilot carries that mark onto the run's own
 * call alone (`carryAppointment`), so the pipeline and Chat both know it as the appointment's. The run has one act:
 * the public answer in the thread of the message that woke it (`chat.agent.answer`), whose sources Chat cuts to what
 * every member may read and whose words the knowledge module's answer use makes. It is offered nothing else.
 *
 * - Whether an agent can run is whether that use is ready for the organization: a model chosen and its AI feature on
 *   (AGH-034, decision 0054).
 * - A run is cancelled when its appointment ends, and its unprompted ones when managed mode is turned off.
 * - Resolves the active space-managing skill (shipped Manage a space or organization-published version) and records it
 *   on the appointer's agent activity (AX4; AGH-020, AGH-021).
 */

export function spaceAgentRuns(deps: {
  registry: CapabilityRegistry;
  models: Pick<ModelService, "available">;
  skills?: Pick<SkillsPort, "forRole">;
  work?: Pick<Work, "record">;
  log?(error: unknown): void;
}): SpaceAgentRuns {
  const running = new Map<string, { delegation: string; managed: boolean; controller: AbortController }>();
  return {
    async available(workspace) {
      const context: ExecutionContext = { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() };
      return deps.models.available(knowledgeAnswerUse, context);
    },
    async wake(context, wake, started, signal) {
      const run = `copilot.space:${randomUUID()}`;
      await started(run);
      const controller = new AbortController();
      signal?.addEventListener("abort", () => controller.abort(), { once: true });
      running.set(run, { delegation: wake.delegation.id, managed: wake.reason === "managed", controller });
      // Built field by field, as every call of a run is: only the mark of this run is carried onto it.
      const call: ExecutionContext = {
        workspace: context.workspace, ...(context.role ? { role: context.role } : {}), actor: context.actor, scopes: context.scopes, channel: "automation",
        requestId: randomUUID(), correlationId: run, ...(context.causationId ? { causationId: context.causationId } : {}), ...(context.localization ? { localization: context.localization } : {}),
      };
      const resolved = deps.skills?.forRole
        ? (await deps.skills.forRole(context.workspace, "spaceAgent", wake.space.skill).catch(() => undefined))
          ?? (await deps.skills.forRole(context.workspace, "spaceAgent").catch(() => undefined))
        : undefined;
      try {
        await deps.registry.execute("chat.agent.answer", { conversation: wake.space.conversation, message: wake.message }, carryAppointment(context, call), controller.signal);
        if (resolved && deps.work && context.actor.kind === "person") {
          await deps.work.record(context, {
            capability: "chat.agent.answer", effect: "write", outcome: "done",
            source: { kind: "conversation", resource: { workspace: context.workspace, type: "chat.conversation", id: wake.space.conversation } },
            chain: run, request: call.requestId,
            skill: { id: resolved.id, name: resolved.name, source: resolved.source },
          }).catch(() => undefined);
        }
      } catch (error) {
        // What fails is the run's own: the pipeline refused it, the appointment ended or the model failed. Nothing is posted.
        deps.log?.(error);
      } finally {
        running.delete(run);
      }
    },
    async cancel(_workspace, delegation, only) {
      for (const entry of running.values()) if (entry.delegation === delegation && (!only || entry.managed)) entry.controller.abort();
    },
  };
}
