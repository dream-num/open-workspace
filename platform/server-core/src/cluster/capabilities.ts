import { clusterCapabilities as definitions, type ClusterRole } from "@open-workspace/core/cluster";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "../capabilities.ts";
import type { Cluster } from "./service.ts";

/*
 * The cluster as capabilities (N2): Admin › Cluster and the command line call these, through the pipeline, which
 * audits each command. Only the deployment's administrators reach them: a cluster is the deployment's, not an
 * organization's.
 */
export function clusterCapabilities(cluster: Cluster): Capability[] {
  const capability = <I,>(definition: Capability["definition"], run: (input: I, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });
  const deployment = (context: ExecutionContext, what: string) => {
    if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", `Only the deployment's administrators ${what}.`);
  };
  return [
    capability<Record<string, never>>(definitions.get, (_input, context) => {
      deployment(context, "see the cluster's machines");
      return cluster.view();
    }),
    capability<{ roles: ClusterRole[]; expiresInMinutes?: number; uses?: number; note?: string }>(definitions.createToken, (input, context) => {
      deployment(context, "make tokens for machines to join the cluster");
      return cluster.createToken(context, input);
    }),
    capability<{ limit?: number }>(definitions.listTokens, (input, context) => {
      deployment(context, "see the cluster's join tokens");
      return cluster.listTokens(input.limit);
    }),
    capability<{ id: string }>(definitions.revokeToken, (input, context) => {
      deployment(context, "revoke join tokens");
      return cluster.revokeToken(context, input.id);
    }),
    capability<{ id: string }>(definitions.removeNode, (input, context) => {
      deployment(context, "remove machines from the cluster");
      return cluster.remove(context, input.id);
    }),
  ];
}
