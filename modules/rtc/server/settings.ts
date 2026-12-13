import { CALL_DEFAULTS } from "@open-workspace/core/call";
import { CALL_AGENT_DEFAULTS } from "@open-workspace/core/call-agent";
import { SIGNALING_LIMITS } from "@open-workspace/core/call-signaling";
import { DEFAULT_EXIT_ADDRESSES, MEDIA_LEASE_LIMIT, exitAddressEntry } from "@open-workspace/core/media-service";
import { callVoiceAddressProblem } from "@open-workspace/core/call-voice-service";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { WorkspaceError } from "@open-workspace/core/errors";
import { rtcProviders } from "./providers.ts";

const deployment = { scopes: [], version: 1, effect: "live" as const };
const organization = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
/** Who may share a screen, from the strictest to the most permissive. */
export const screenSharing = ["hosts", "everyone"] as const;

export const rtcSettings: ServerConfigDefinition[] = [
  { ...deployment, key: "rtc.provider", type: "enum", options: rtcProviders.map((provider) => provider.id), optionLabels: Object.fromEntries(rtcProviders.map((provider) => [provider.id, provider.name])), default: "mediasoup", effect: "restart", label: "Media provider",
    description: "The registered implementation that carries calls' media, reached at the media service's address over the workspace's media protocol." },
  { ...deployment, key: "rtc.mediaCluster", type: "boolean", default: false, effect: "restart", label: "Use cluster media nodes",
    description: "Place new rooms on active media machines in this cluster. Drain calls before switching between this mode and a single service address." },
  { ...deployment, key: "rtc.mediaUrl", type: "url", label: "Media service address",
    description: "Private HTTP or HTTPS address of the workspace's optional media service." },
  { ...deployment, key: "rtc.mediaSecret", type: "secret", label: "Media service secret",
    description: "Shared secret for requests between the workspace and its media service." },
  { ...deployment, key: "rtc.mediaRegion", type: "string", label: "Media service region",
    description: "The region the media service runs in, as Admin › Account › Data regions names it. Left empty, an organization whose policy limits where its data is processed has calls without audio or video.",
    // A region's id as the region module writes it, so that it is never a host name or a vendor's string taken as it is.
    normalize(value) {
      const region = String(value).trim().toLowerCase();
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(region)) throw new WorkspaceError("invalid_input", "rtc.mediaRegion is a region's id: lower-case letters, digits and hyphens.");
      return region;
    } },
  { ...deployment, key: "rtc.meetingParticipants", type: "integer", default: CALL_DEFAULTS.participants, minimum: 2, maximum: 2000, label: "People per meeting",
    description: "Maximum distinct people present in a meeting. Additional devices of the same person share their place. Choose a limit the media deployment can serve." },
  { ...deployment, key: "rtc.mediaTimeoutSeconds", type: "integer", default: 5, minimum: 1, maximum: 60, label: "Media service time limit",
    description: "How long the workspace waits for the media service to answer, in seconds, before it asks what became of the request." },
  { ...deployment, key: "rtc.signalingBurst", type: "integer", default: SIGNALING_LIMITS.burst, minimum: 20, maximum: 2000, label: "Signaling requests at once",
    description: "How many signaling requests one device in a call may send at once. Joining a call of sixteen takes about sixty." },
  { ...deployment, key: "rtc.signalingPerSecond", type: "integer", default: SIGNALING_LIMITS.perSecond, minimum: 1, maximum: 200, label: "Signaling requests per second",
    description: "How many signaling requests per second one device in a call may go on sending once it used up what it may send at once." },
  { ...deployment, scopes: ["installation"], retainResetVersion: true, key: "rtc.turnUrls", type: "list", label: "STUN and TURN servers",
    description: "Addresses used for media connectivity, such as stun:stun.example.com:3478 or turns:turn.example.com:443?transport=tcp." },
  { ...deployment, scopes: ["installation"], retainResetVersion: true, key: "rtc.turnSecret", type: "secret", label: "TURN secret",
    description: "Shared secret for issuing short-lived TURN credentials." },
  { ...deployment, scopes: ["installation"], retainResetVersion: true, key: "rtc.turnCredentialSeconds", type: "integer", default: CALL_DEFAULTS.turnCredentialSeconds, minimum: 60, maximum: 86_400, label: "TURN credential lifetime",
    description: "How long the TURN credential a device is given when it joins or restarts its connection lasts, in seconds. A day is what the REST API for TURN servers recommends." },
  { ...deployment, key: "rtc.mediaLeaseSeconds", type: "integer", default: CALL_DEFAULTS.leaseSeconds, minimum: 3, maximum: MEDIA_LEASE_LIMIT, label: "Media authorization lease",
    description: "How long the media service lets a device's audio and video go on without the workspace renewing it, in seconds: the longest a removal takes to stop media when the workspace cannot reach the media service." },
  { ...deployment, key: "rtc.reconnectGraceSeconds", type: "integer", default: CALL_DEFAULTS.reconnectGraceSeconds, minimum: 1, maximum: 300, label: "Reconnection grace",
    description: "How long a device whose connection dropped keeps its place in a call, in seconds, before it counts as gone." },
  { ...deployment, key: "rtc.voiceLeaseSeconds", type: "integer", default: CALL_AGENT_DEFAULTS.leaseSeconds, minimum: 3, maximum: 7, effect: "restart", label: "Agent session lease",
    description: "How long the worker that holds an agent in a call keeps it without renewing, in seconds; it renews three times a lease. Another worker takes the agent over once the lease ran out, within a lease and a renewal: at most 7 keeps that under the 10 seconds people wait for it." },
  { ...deployment, key: "rtc.callVoiceUrl", type: "url", label: "Call voice service address",
    description: "Private address of the optional call voice service, through which captions and an appointed agent hear a call: HTTPS, or HTTP on a loopback address, since its stream carries what people say.",
    normalize(value) {
      const problem = callVoiceAddressProblem(String(value));
      if (problem) throw new WorkspaceError("invalid_input", problem);
      return String(value);
    } },
  { ...deployment, key: "rtc.callVoiceSecret", type: "secret", label: "Call voice service secret",
    description: "Shared secret for requests and streams between the workspace and its call voice service, at least 32 bytes." },
  { ...deployment, key: "rtc.callVoiceAddresses", type: "list", default: [...DEFAULT_EXIT_ADDRESSES], label: "Call voice service addresses",
    description: "Where the media service may send a call's microphones for the call voice service to hear: IP addresses and IPv4 networks. An address the call voice service asks for elsewhere is refused, and nothing is sent there.",
    normalize(value) {
      const entries = (Array.isArray(value) ? value : String(value).split(",")).map((entry) => String(entry).trim()).filter(Boolean);
      if (!entries.every(exitAddressEntry)) throw new WorkspaceError("invalid_input", "rtc.callVoiceAddresses lists IP addresses and IPv4 networks such as 10.0.0.0/8.");
      return entries;
    } },
  { ...deployment, key: "rtc.grantKey", type: "secret", effect: "restart", label: "Join grant key",
    description: "Signing key shared by workspace instances that issue or verify join grants." },
  { ...deployment, key: "rtc.joinGrantSeconds", type: "integer", default: 60, minimum: 10, maximum: 600, label: "Join grant lifetime",
    description: "How long a join grant remains valid, in seconds." },
  { ...organization, key: "rtc.screenSharing", type: "enum", options: [...screenSharing], optionLabels: { hosts: "Only hosts", everyone: "Everyone" }, default: "everyone", label: "Screen sharing in new calls",
    description: "Who may share a screen in a call that starts: everyone in it, Google Meet's default, or only its hosts. A call's hosts change it for their call." },
  { ...organization, key: "rtc.maxCallDurationMinutes", type: "integer", default: CALL_DEFAULTS.maxDurationMinutes, minimum: 1, maximum: CALL_DEFAULTS.maxDurationMinutes, narrows: true, label: "Maximum meeting duration (minutes)",
    description: "Longest a single meeting call may run in minutes, up to 1440 (24 hours). Active calls reaching the limit end cleanly." },
];
