import type { AccessReason } from "@open-workspace/core/operations";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * Why someone can or cannot, beyond sharing (EN3; ENT-045). The authorization service explains a person's role and the
 * file's settings; what else decides whether they may open a file, such as its protection and the browsers approved
 * for it (EN2, decision 0044), is told by the module that keeps it, through this registry, so that Admin's answer and
 * the command line's need nothing added when such a module arrives. The server binds the registry; a module that has
 * reasons to give registers a provider when it starts.
 */

export interface AccessReasonProvider {
  /** What this module adds about the person and the resource, each reason saying whether it allows or refuses. */
  reasons(workspace: string, user: string, resource: ResourceRef): Promise<AccessReason[]>;
}

export interface AccessReasons {
  register(provider: AccessReasonProvider): void;
  /** Every provider's reasons; one that fails says so instead of being left out silently. */
  of(workspace: string, user: string, resource: ResourceRef): Promise<AccessReason[]>;
}

export function accessReasons(): AccessReasons {
  const providers: AccessReasonProvider[] = [];
  return {
    register(provider) {
      providers.push(provider);
    },
    async of(workspace, user, resource) {
      const answers = await Promise.all(providers.map((provider) => provider.reasons(workspace, user, resource)
        .catch((error: unknown): AccessReason[] => [{ kind: "protection", message: `A module could not say: ${error instanceof Error ? error.message : String(error)}` }])));
      return answers.flat();
    },
  };
}

export const ACCESS_REASONS = token<AccessReasons>("workspace.access-reasons", "what other modules say about whether someone may reach a resource");
