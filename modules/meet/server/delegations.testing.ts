import { randomUUID } from "node:crypto";
import { delegationInForce, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AgentDelegations, DelegationPlaceRules } from "@open-workspace/server-core/agent-delegations";

/*
 * A stand-in keeper of agent delegations, for the packages that build against the port before AX1's keeper is merged
 * (docs/design/agent-host.md, section 14), for the API's tests and the testing module of fixture.ts. It keeps appointments in memory and does what the port's contract says of
 * appointing, changing and ending them; it rules on no call, since the pipeline's rule is AX1's. A test that used it
 * moves to the real keeper once Identity provides one.
 */
export function delegationsStandIn(now: () => number = Date.now) {
  const kept = new Map<string, AgentDelegation>();
  const listeners = new Set<(delegation: AgentDelegation) => void>();
  const rules: DelegationPlaceRules[] = [];
  const bindings: { delegation: string; binding: unknown }[] = [];
  const copy = (delegation: AgentDelegation) => structuredClone(delegation);
  const inForce = (delegation: AgentDelegation) => delegationInForce(delegation, now());
  const port: AgentDelegations = {
    register(place) { rules.push(place); },
    async appoint(context, wanted) {
      for (const held of kept.values()) {
        if (!inForce(held) || held.workspace !== context.workspace || held.place.type !== wanted.place.type || held.place.id !== wanted.place.id || held.role !== wanted.role) continue;
        if (held.appointedBy !== wanted.appointedBy) throw new WorkspaceError("conflict", "Another person's agent holds this role here.");
        if (held.agent.id === wanted.agent.id) return copy(held);
        await port.end(context, held.id, "replaced");
      }
      const made: AgentDelegation = { id: randomUUID(), workspace: context.workspace, place: wanted.place, role: wanted.role, agent: wanted.agent, appointedBy: wanted.appointedBy,
        free: [...wanted.free], ask: [...wanted.ask], never: [...wanted.never], source: wanted.source, startsAt: wanted.startsAt ?? now(),
        ...(wanted.expiresAt != null && { expiresAt: wanted.expiresAt }), revision: 1 };
      kept.set(made.id, made);
      return copy(made);
    },
    async get(workspace, id) {
      const held = kept.get(id);
      return held && held.workspace === workspace ? copy(held) : undefined;
    },
    async inForce(workspace, place) {
      return [...kept.values()].filter((held) => held.workspace === workspace && held.place.type === place.type && held.place.id === place.id && inForce(held)).map(copy);
    },
    async update(context, id, revision, change) {
      const held = kept.get(id);
      if (!held || held.workspace !== context.workspace || !inForce(held)) throw new WorkspaceError("not_found", "There is no such appointment in force.");
      if (held.appointedBy !== context.actor.id) throw new WorkspaceError("forbidden", "Only the one who appointed changes an appointment.");
      if (held.revision !== revision) throw new WorkspaceError("conflict", "The appointment changed. Read it again.");
      Object.assign(held, { ...(change.free && { free: [...change.free] }), ...(change.ask && { ask: [...change.ask] }), ...(change.never && { never: [...change.never] }), revision: held.revision + 1 });
      if (change.expiresAt === null) delete held.expiresAt;
      else if (change.expiresAt !== undefined) held.expiresAt = change.expiresAt;
      return copy(held);
    },
    async end(context, id, reason) {
      const held = kept.get(id);
      if (!held || held.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such appointment.");
      if (held.endedAt === undefined) {
        Object.assign(held, { endedAt: now(), ended: reason, ...(context.actor.kind === "person" && { endedBy: context.actor.id }), revision: held.revision + 1 });
        for (const listener of [...listeners]) listener(copy(held));
      }
      return copy(held);
    },
    async bind(delegation, binding) { bindings.push({ delegation, binding }); },
    onEnd(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async rule() { return undefined; },
    async of(workspace, agent) { return [...kept.values()].filter((held) => held.workspace === workspace && held.agent.id === agent && inForce(held)).map(copy); },
  };
  return { port, kept, rules, bindings };
}
