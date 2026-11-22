import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

const deployment = { scopes: [], version: 1, effect: "live" as const };

export const rtcSettings: ServerConfigDefinition[] = [
  { ...deployment, key: "rtc.mediaUrl", type: "url", label: "Media service address",
    description: "Private HTTP or HTTPS address of the workspace's optional media service." },
  { ...deployment, key: "rtc.mediaSecret", type: "secret", label: "Media service secret",
    description: "Shared secret for requests between the workspace and its media service." },
  { ...deployment, key: "rtc.turnUrls", type: "list", label: "STUN and TURN servers",
    description: "Addresses used for media connectivity, such as stun:stun.example.com:3478 or turns:turn.example.com:443?transport=tcp." },
  { ...deployment, key: "rtc.turnSecret", type: "secret", label: "TURN secret",
    description: "Shared secret for issuing short-lived TURN credentials." },
  { ...deployment, key: "rtc.grantKey", type: "secret", effect: "restart", label: "Join grant key",
    description: "Signing key shared by workspace instances that issue or verify join grants." },
  { ...deployment, key: "rtc.joinGrantSeconds", type: "integer", default: 60, minimum: 10, maximum: 600, label: "Join grant lifetime",
    description: "How long a join grant remains valid, in seconds." },
];
