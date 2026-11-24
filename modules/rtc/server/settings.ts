import { SIGNALING_LIMITS } from "@open-workspace/core/call-signaling";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

const deployment = { scopes: [], version: 1, effect: "live" as const };

export const rtcSettings: ServerConfigDefinition[] = [
  { ...deployment, key: "rtc.mediaUrl", type: "url", label: "Media service address",
    description: "Private HTTP or HTTPS address of the workspace's optional media service." },
  { ...deployment, key: "rtc.mediaSecret", type: "secret", label: "Media service secret",
    description: "Shared secret for requests between the workspace and its media service." },
  { ...deployment, key: "rtc.mediaTimeoutSeconds", type: "integer", default: 5, minimum: 1, maximum: 60, label: "Media service time limit",
    description: "How long the workspace waits for the media service to answer, in seconds, before it asks what became of the request." },
  { ...deployment, key: "rtc.signalingBurst", type: "integer", default: SIGNALING_LIMITS.burst, minimum: 20, maximum: 2000, label: "Signaling requests at once",
    description: "How many signaling requests one device in a call may send at once. Joining a call of sixteen takes about sixty." },
  { ...deployment, key: "rtc.signalingPerSecond", type: "integer", default: SIGNALING_LIMITS.perSecond, minimum: 1, maximum: 200, label: "Signaling requests per second",
    description: "How many signaling requests per second one device in a call may go on sending once it used up what it may send at once." },
  { ...deployment, key: "rtc.turnUrls", type: "list", label: "STUN and TURN servers",
    description: "Addresses used for media connectivity, such as stun:stun.example.com:3478 or turns:turn.example.com:443?transport=tcp." },
  { ...deployment, key: "rtc.turnSecret", type: "secret", label: "TURN secret",
    description: "Shared secret for issuing short-lived TURN credentials." },
  { ...deployment, key: "rtc.grantKey", type: "secret", effect: "restart", label: "Join grant key",
    description: "Signing key shared by workspace instances that issue or verify join grants." },
  { ...deployment, key: "rtc.joinGrantSeconds", type: "integer", default: 60, minimum: 10, maximum: 600, label: "Join grant lifetime",
    description: "How long a join grant remains valid, in seconds." },
];
