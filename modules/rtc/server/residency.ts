import { CALL_RESOURCE } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ProviderPlacement, RegionPolicyService } from "@open-workspace/server-core/region";

/*
 * Where a call's media is computed, against the organization's residency policy (R8; RTC-050, RAT-28; G9).
 *
 * The media service decrypts and forwards a call's audio and video: it processes the organization's data, in the
 * region `rtc.mediaRegion` declares for it. Before a call's room is placed there the region module's check is asked,
 * at every join, and a refusal is written to the audit log by that module. A refused call goes on without media:
 * its people are in it, are told why, and no grant to any media is issued. A service whose region nobody declared
 * does not count as meeting a policy that limits processing (RTC-050); where nothing limits, it is this deployment's.
 */

export interface MediaRefusal { state: "not_configured" | "unavailable"; reason: string }

const undeclared = "The media service's region is not declared, and your organization limits where its data may be processed. A deployment administrator sets WORKSPACE_RTC_MEDIA_REGION; until then calls have no audio or video.";

export function mediaResidency(configuration: ConfigurationService, region: RegionPolicyService | undefined) {
  const mediaRegion = async () => (await configuration.value<string>("rtc.mediaRegion"))?.trim() || undefined;
  const target = (call: string | undefined, workspace: string, where: string | undefined) => ({
    service: "rtc", ...(where ? { region: where } : {}), ...(call ? { resources: [{ workspace, type: CALL_RESOURCE, id: call }] } : {}),
  });

  /**
   * Why the call's media may not be placed for the context's organization, or nothing when it may. With `record`,
   * a refusal by the policy is written to the audit log; without, the same answer is only given.
   */
  async function refusal(context: ExecutionContext, call?: string, record = true): Promise<MediaRefusal | undefined> {
    if (!region) return undefined;
    const where = await mediaRegion();
    if (!where) {
      const decision = await region.decide(context, "process", target(call, context.workspace, undefined));
      if (decision.limited) return { state: "not_configured", reason: undeclared };
      return decision.allowed ? undefined : { state: decision.code === "unavailable" ? "unavailable" : "not_configured", reason: decision.reason ?? undeclared };
    }
    if (!record) {
      const decision = await region.decide(context, "process", target(call, context.workspace, where));
      return decision.allowed ? undefined : { state: decision.code === "unavailable" ? "unavailable" : "not_configured", reason: decision.reason ?? `Your organization does not allow its data to be processed in ${where}.` };
    }
    try {
      await region.check(context, "process", target(call, context.workspace, where));
      return undefined;
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      if (error.code === "forbidden") return { state: "not_configured", reason: `${error.message} Calls go on without audio or video.` };
      if (error.code === "unavailable") return { state: "unavailable", reason: error.message };
      throw error;
    }
  }

  /** The media service as a place the organization's data is computed in, for the operations view and a move's plan. */
  async function placements(configured: boolean): Promise<ProviderPlacement[]> {
    if (!configured) return [];
    const where = await mediaRegion();
    return [{ id: "rtc.media", name: "Media service", kind: "media", ...(where ? { region: where } : {}), stores: false, processes: true }];
  }

  /** Whether a residency policy is asked at all: the region module is installed. */
  return { refusal, placements, region: mediaRegion, enforced: Boolean(region) };
}
export type MediaResidency = ReturnType<typeof mediaResidency>;
