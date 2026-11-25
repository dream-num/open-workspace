import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ProviderPlacement, RegionPolicyService, ResidencyAction, ResidencyTarget } from "@open-workspace/server-core/region";

/*
 * Where a recording is made and kept, against the organization's residency policy (R8 for recording; RAT-28,
 * RTC-050, RTC-061; G9), as rtc's residency.ts holds a call's media to it:
 *
 * - The recorder decodes the call's tracks and keeps their segments until they are copied: it processes and stores the
 *   organization's data in the region `recording.recorderRegion` declares for it. A recorder whose region nobody
 *   declared does not meet a policy that limits processing or storing.
 * - The recording is kept in the workspace's own store, which is this deployment: `store` there.
 *
 * Each is asked of the region module's check when a host starts a recording, which writes a refusal to the audit log,
 * and the store again in the recording queue before a byte is copied, since the policy may have changed meanwhile.
 * Without the region module nothing limits, and nothing here asks.
 */

export const RECORDER_PLACEMENT = "recording.recorder";

const undeclared = "Recording is refused: the recorder's region is not declared, and your organization limits where its data may be processed and stored. A deployment administrator sets WORKSPACE_RECORDING_REGION.";

export function recordingResidency(configuration: ConfigurationService, region: RegionPolicyService | undefined) {
  const recorderRegion = async () => (await configuration.value<string>("recording.recorderRegion"))?.trim() || undefined;
  const of = (call: string | undefined, workspace: string): ResourceRef[] | undefined => call ? [{ workspace, type: "rtc.call", id: call }] : undefined;

  /** The questions a recording asks: the recorder processes and keeps segments in its region; the store keeps the result here. */
  async function questions(workspace: string, call?: string): Promise<{ action: ResidencyAction; target: ResidencyTarget; recorder: boolean }[]> {
    const where = await recorderRegion(), resources = of(call, workspace);
    const recorder = { service: "recording", ...(where ? { region: where } : {}), ...(resources ? { resources } : {}) };
    const store = { service: "recording", ...(resources ? { resources } : {}) };
    return [{ action: "process", target: recorder, recorder: true }, { action: "store", target: recorder, recorder: true }, { action: "store", target: store, recorder: false }];
  }

  /**
   * Why a recording of `call` may not be made for the context's organization, or nothing when it may. With `record`,
   * the check is asked as the region module asks it, and a refusal is written to the audit log; without, it is only
   * decided, for what a page shows before anyone presses Start.
   */
  async function refusal(context: ExecutionContext, call?: string, record = true): Promise<WorkspaceError | undefined> {
    if (!region) return undefined;
    const declared = Boolean(await recorderRegion());
    for (const { action, target, recorder } of await questions(context.workspace, call)) {
      if (recorder && !declared) {
        // Nobody said where the recorder runs: it meets no policy that limits, and is this deployment's where none does.
        const decision = await region.decide(context, action, target);
        if (decision.limited) return new WorkspaceError("not_configured", undeclared);
        if (!decision.allowed) return new WorkspaceError(decision.code === "unavailable" ? "unavailable" : "forbidden", `Recording is refused: ${decision.reason}`);
        continue;
      }
      if (!record) {
        const decision = await region.decide(context, action, target);
        if (!decision.allowed) return new WorkspaceError(decision.code === "unavailable" ? "unavailable" : "forbidden", `Recording is refused: ${decision.reason}`);
        continue;
      }
      try {
        await region.check(context, action, target);
      } catch (error) {
        if (!isWorkspaceError(error) || (error.code !== "forbidden" && error.code !== "unavailable")) throw error;
        return new WorkspaceError(error.code, `Recording is refused: ${error.message}`);
      }
    }
    return undefined;
  }

  /** Whether the recording may be copied into the workspace's store now, asked in the recording queue: the refusal, or nothing. */
  async function storing(context: ExecutionContext, call: string): Promise<WorkspaceError | undefined> {
    if (!region) return undefined;
    try {
      await region.check(context, "store", { service: "recording", resources: of(call, context.workspace) });
      return undefined;
    } catch (error) {
      if (!isWorkspaceError(error) || (error.code !== "forbidden" && error.code !== "unavailable")) throw error;
      return error;
    }
  }

  /** The recorder as a place the organization's data is computed and kept in, for the operations view and a move's plan. */
  async function placements(configured: boolean): Promise<ProviderPlacement[]> {
    if (!configured) return [];
    const where = await recorderRegion();
    return [{ id: RECORDER_PLACEMENT, name: "Recorder", kind: "recorder", ...(where ? { region: where } : {}), stores: true, processes: true }];
  }

  return { refusal, storing, placements, region: recorderRegion };
}
export type RecordingResidency = ReturnType<typeof recordingResidency>;
