import { recordingQualities } from "@open-workspace/core/call-artifacts";
import { DEFAULT_EXIT_ADDRESSES, exitAddressEntry } from "@open-workspace/core/media-service";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

const deployment = { scopes: [], version: 1, effect: "live" as const };

/** Whether a transcript follows a recording by itself (RTC-040, RTC-048): never, after a complete one, or after a partial one too. */
export const transcriptionAfter = ["off", "ready", "ready-or-partial"] as const;

export const recordingSettings: ServerConfigDefinition[] = [
  { key: "recording.allowed", version: 1, type: "boolean", default: false, effect: "live", scopes: ["organization"], narrows: true,
    label: "Allow recording", description: "Allow an authorized host to record. Organizations can turn recording off when the deployment allows it." },
  { key: "recording.autoStart", version: 1, type: "boolean", default: false, effect: "live", scopes: ["organization"],
    label: "Automatically record meetings", description: "Start recording microphones, cameras and screen shares when a host joins a Meet call with media. Recording must be allowed. Once stopped, it stays stopped until a host starts it again." },
  { key: "recording.quality", version: 1, type: "enum", options: [...recordingQualities],
    optionLabels: { standard: "Standard (720p)", high: "High (1080p)", screen_hd: "High-detail shared screen (1080p)" },
    default: "standard", effect: "live", scopes: ["organization"],
    label: "Recording quality for shared screens", description: "Default video and shared-screen recording quality: standard 720p, high 1080p, or high-detail shared screen for crisp slides and text." },
  { key: "recording.retentionDays", version: 1, type: "integer", minimum: 1, effect: "live", scopes: ["organization"], narrows: true,
    label: "Recording retention", description: "Maximum days to keep a recording. An organization may shorten the deployment's limit. Unset, no time limit is specified here." },
  { ...deployment, key: "recording.recorderUrl", env: "WORKSPACE_RECORDING_URL", type: "url", label: "Recorder address",
    description: "Private HTTP or HTTPS address of the recorder service. Unset, recording reports that it is not configured and calls go on." },
  { ...deployment, key: "recording.recorderSecret", env: "WORKSPACE_RECORDING_SECRET", type: "secret", label: "Recorder secret",
    description: "Shared secret, of at least 32 bytes, for requests between the workspace and its recorder." },
  { ...deployment, key: "recording.recorderRegion", env: "WORKSPACE_RECORDING_REGION", type: "string", label: "Recorder region",
    description: "The region the recorder runs in, as Admin › Account › Data regions names it. Left empty, an organization whose policy limits where its data is processed or stored cannot record.",
    // A region's id as the region module writes it, as rtc.mediaRegion is.
    normalize(value) {
      const region = String(value).trim().toLowerCase();
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(region)) throw new WorkspaceError("invalid_input", "recording.recorderRegion is a region's id: lower-case letters, digits and hyphens.");
      return region;
    } },
  { ...deployment, key: "recording.recorderTimeoutSeconds", type: "integer", default: 10, minimum: 1, maximum: 120, label: "Recorder time limit",
    description: "How long the workspace waits for the recorder to answer one request, in seconds." },
  { ...deployment, key: "recording.exitAddresses", type: "list", default: [...DEFAULT_EXIT_ADDRESSES], label: "Recorder addresses",
    description: "The IP addresses and IPv4 networks, such as 10.0.4.0/24, a recorder may ask the media service to send tracks to. An address off the media service's host is sent with SRTP.",
    normalize(value) {
      const entries = (Array.isArray(value) ? value : String(value).split(",")).map((entry) => String(entry).trim()).filter(Boolean);
      if (!entries.every(exitAddressEntry)) throw new WorkspaceError("invalid_input", "recording.exitAddresses lists IP addresses and IPv4 networks such as 10.0.0.0/8.");
      return entries;
    } },
  { key: "recording.transcription", version: 1, type: "enum", options: [...transcriptionAfter], default: "off", effect: "live", scopes: ["organization"],
    label: "Transcribe recordings", description: "Whether a transcript is made by itself once a recording ends: never, after a complete recording, or also after a partial one. Nothing starts by itself unless an administrator says so." },
];
