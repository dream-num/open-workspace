import { personInPerson } from "@open-workspace/core/agent-delegation";
import { callAgentCapabilities, type Caption } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";

/*
 * Captions in a call (MA2; AGH-113, AGH-011, AGH-026; docs/design/agent-host.md, sections 7 and 11): a person turns
 * them on for their own devices, with or without an agent in the call, where the organization turned live captions
 * on, and reads what was said since they were admitted. Nobody else is told.
 *
 * Captions are not a tap: both capabilities are served over HTTP to the page and the apps' own sessions alone, and
 * refuse a caller that is an agent or an app acting for the person (`personInPerson`). What is heard and shown is
 * RTC's (CALL_AGENTS); what recognizes it is the transcription module's.
 */

/** The use live captions are recognized through, which the transcription module declares in its feature `transcription.live`. */
export const LIVE_CAPTIONS_USE = "transcription.live";

const forPerson = (context: ExecutionContext) => {
  if (!personInPerson(context)) throw new WorkspaceError("forbidden", "Captions are read by a person in the call, for themselves: an agent or an app cannot turn them on or read them.");
};

export function captionCapabilities(
  agents: () => CallAgents | undefined,
  models: () => ModelService | undefined,
  enrich?: (context: ExecutionContext, call: string, captions: Caption[], signal?: AbortSignal) => Promise<Caption[]>,
): Capability[] {
  async function availability(context: ExecutionContext): Promise<Availability> {
    const current = agents();
    if (!current) return { state: "not_configured", reason: "Calls are not installed, so a call has nothing to caption." };
    const hearing = await current.hearingAvailable?.(context);
    if (hearing && hearing.state !== "ready") return hearing;
    const service = models();
    if (!service) return { state: "not_configured", reason: "Live captions need the models module." };
    return service.available(LIVE_CAPTIONS_USE, context);
  }
  const port = () => {
    const found = agents();
    if (!found) throw new WorkspaceError("not_configured", "Calls are not installed, so a call has nothing to caption.");
    return found;
  };
  const set: Capability<{ call: string; on: boolean }, { on: boolean }> = {
    definition: callAgentCapabilities.captions,
    availability,
    async run({ call, on }, context) {
      forPerson(context);
      return { on: await port().captions(context, call, on) };
    },
  };
  const list: Capability<{ call: string; after?: number; limit?: number }, { captions: Caption[]; position: number }> = {
    definition: callAgentCapabilities.captionList,
    availability,
    async run({ call, after, limit }, context, signal) {
      forPerson(context);
      const result = await port().captionsAfter(context, call, after, limit);
      if (!enrich || !result.captions.length) return result;
      return { captions: await enrich(context, call, result.captions, signal), position: result.position };
    },
  };
  return [set, list] as Capability[];
}
