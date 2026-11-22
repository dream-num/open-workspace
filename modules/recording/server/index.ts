import { minutesActions, recordingActions, transcriptActions, type ArtifactAction } from "@open-workspace/core/call";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { ARTIFACT_PERMISSIONS, RTC_PERMISSIONS, artifactTypes, type ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { createArtifactPermissions } from "./permissions.ts";
import { recordingSettings } from "./settings.ts";

const id = { type: "string", minLength: 1, maxLength: 256 };
const channels = ["http", "mcp", "cli", "automation"] as const;
function capability(permissions: ArtifactPermissions): Capability {
  return {
    definition: {
      id: "recording.permission.check", module: "recording", version: 1, kind: "query",
      description: "Check whether you may start or stop recording a call, or do a specified action on its recording, transcript or minutes. Use the resource's stable id.",
      input: { type: "object", required: ["type", "id", "action"], additionalProperties: false, properties: {
        type: { enum: ["rtc.call", ...artifactTypes] }, id, action: { enum: [...recordingActions, ...transcriptActions, ...minutesActions] },
      } },
      output: { type: "object", required: ["allowed"], properties: { allowed: { const: true } } },
      requires: { scopes: ["read"] }, channels, effect: "none", execution: "inline", openWorld: false, idempotent: true,
    },
    async run(input, context) {
      const action = input.action as ArtifactAction;
      if (input.type === "rtc.call" && (action === "recording.start" || action === "recording.stop")) {
        await permissions.record(context, String(input.id), action);
      } else {
        await permissions.artifact(context, { workspace: context.workspace, type: String(input.type), id: String(input.id) }, action);
      }
      return { allowed: true };
    },
  };
}
export const recording: ServerModule = {
  manifest: { id: "recording", version: "0.1.0", platform: PLATFORM_API, configuration: recordingSettings,
    requires: [RTC_PERMISSIONS, AUTHORIZATION, CONFIGURATION, AUDIT_LOG, MEMBERSHIPS], provides: [ARTIFACT_PERMISSIONS] },
  start(_context, services) {
    const permissions = createArtifactPermissions(services.get(RTC_PERMISSIONS), services.get(AUTHORIZATION), services.get(CONFIGURATION), services.get(AUDIT_LOG), services.get(MEMBERSHIPS));
    services.provide(ARTIFACT_PERMISSIONS, permissions);
    return { capabilities: [capability(permissions)] };
  },
};
