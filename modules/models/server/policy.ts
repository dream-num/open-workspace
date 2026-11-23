import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { ModelConnection, ModelEntry } from "./repository.ts";

/*
 * What an organization allows of a call, asked before it is made (docs/design/models.md, section 4, step 2): whether
 * the data may go to a connection, and whether the budget holds. `calls.ts` asks it for every model a use would try,
 * so a fallback never crosses it, and answers the refusal with its reason.
 *
 * Policies and budgets as a whole are package A2's. Voice input (V1) brings the two its acceptance needs, for speech
 * alone (`voice-settings.ts`): speech kept on the company's own connections, and a month's budget in seconds of
 * audio. A2 replaces what is behind this interface, not the place it is asked from.
 */
export interface ModelPolicy {
  /** Why a call of this use may not go to this model for this caller, or `undefined` when it may. */
  refuses(candidate: { connection: ModelConnection; model: ModelEntry }, use: ModelUseDeclaration, context: ExecutionContext): Promise<string | undefined>;
  /** Why the budget of this use does not hold another call, or `undefined` when it does. */
  spent(use: ModelUseDeclaration, context: ExecutionContext): Promise<string | undefined>;
}

/** Add a use's own organization data-location switch to the policy checked for every candidate. */
export function withPrivateConnections(policy: ModelPolicy, config: ConfigurationService): ModelPolicy {
  return {
    ...policy,
    async refuses(candidate, use, context) {
      if (use.privateConnectionSetting && !candidate.connection.private) {
        const restricted = await config.value<boolean>(use.privateConnectionSetting, placesOf(context.workspace));
        if (restricted !== false) return "This use is restricted to connections marked private by the deployment.";
      }
      return policy.refuses(candidate, use, context);
    },
  };
}
