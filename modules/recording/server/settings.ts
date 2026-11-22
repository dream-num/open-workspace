import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

export const recordingSettings: ServerConfigDefinition[] = [
  { key: "recording.allowed", version: 1, type: "boolean", default: false, effect: "live", scopes: ["organization"], narrows: true,
    label: "Allow recording", description: "Allow an authorized host to record. Organizations can turn recording off when the deployment allows it." },
  { key: "recording.retentionDays", version: 1, type: "integer", minimum: 1, effect: "live", scopes: ["organization"], narrows: true,
    label: "Recording retention", description: "Maximum days to keep a recording. An organization may shorten the deployment's limit. Unset, no time limit is specified here." },
];
