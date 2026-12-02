import type { ExecutionContext } from "@open-workspace/core/context";
import { REQUEST_RESOURCE, requestOperations as operations, type RequestState } from "@open-workspace/core/request";
import { agentCall } from "../agents.ts";
import type { Placement, ResourceResolver } from "../authorization.ts";
import type { Capability } from "../capabilities.ts";
import type { Requests } from "./service.ts";

/*
 * Requests for the page, programs and flows (AGP-030, AGP-033): what the caller asked, what waits for the caller's
 * decision, taking an asking back, and deciding. Deciding is served to the signed-in person alone; an app reads and
 * follows its requests and never answers them.
 */

/** A request reaches whoever asked it and whoever may decide it now, and nobody else: its events too (K2). */
export function requestResourceResolver(requests: Requests): ResourceResolver {
  return {
    type: REQUEST_RESOURCE,
    async resolve(workspace, ids, caller) {
      const found = new Map<string, Placement>();
      if (caller.workspace !== workspace) return found;
      for (const id of ids) if (await requests.concerns(caller, id)) found.set(id, { owner: caller.actor.id, parents: [] });
      return found;
    },
  };
}

export function requestCapabilities(requests: Requests): Capability[] {
  // An app's call names the request as a resource, so that its grant is asked for it; the service decides who sees it.
  const target = (id: unknown, context: ExecutionContext, action: string) => agentCall(context)
    ? [{ resource: { workspace: context.workspace, type: REQUEST_RESOURCE, id: String(id) }, action }] : [];
  return [
    { definition: operations.list, run: (input: { role?: "asker" | "decider" | "decided"; states?: RequestState[]; limit?: number }, context) => requests.list(context, input) },
    { definition: operations.get, resources: ({ id }, context) => target(id, context, "read"), run: (input: { id: string }, context) => requests.get(context, input.id) },
    { definition: operations.cancel, resources: ({ id }, context) => target(id, context, "edit"), run: (input: { id: string }, context) => requests.cancel(context, input.id) },
    {
      definition: operations.decide, resources: ({ id }, context) => target(id, context, "edit"),
      run: (input: { id: string; decision: "approve" | "decline"; reason?: string }, context) => requests.decide(context, input.id, input.decision, input.reason),
    },
  ] as Capability[];
}
