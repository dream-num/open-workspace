import { relayInstallation } from "./relay-settings.ts";
import { administrationLeftOut } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CALL_DEFAULTS } from "@open-workspace/core/call";
import { MEDIA_RPC, type MediaNode } from "@open-workspace/core/media-service";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { MediaServiceError, mediaServiceClient } from "./media-client.ts";
import { providerSchema, rtcProviders, type RtcProviderDescription } from "./providers.ts";
import { probeIceServer, type IceProbe } from "./probe.ts";
import type { MediaResidency } from "./residency.ts";
import { parseIceUrl } from "./turn.ts";

/*
 * What calls can do in this deployment and for the caller's organization, and the deployment's checks (R8; RTC-005,
 * RTC-006, RTC-049, RTC-050, RAT-02, RAT-28).
 *
 * `rtc.service.get` is everyone's: the page asks it before it offers what needs media, and a program before it
 * promises a call with audio. It is read from the settings and the residency policy alone, so asking it costs no
 * request to the media service. `rtc.deployment.check` is administration: it asks the media service itself to
 * describe itself, signed as every request to it is, and says what is missing or wrong, each check with whether it
 * only changes what people get or stops work. Neither ever answers the service's address or a secret (RTC-015).
 */

type CheckState = "ok" | "degraded" | "failed";
export interface DeploymentCheck { id: string; state: CheckState; affects: "display" | "business"; message: string }

const SECRET_BYTES = MEDIA_RPC.secretBytes;
/** Addresses only a private network reaches (RFC 1918, RFC 4193, loopback and link-local). */
const PRIVATE = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0$|::1?$|f[cd][0-9a-f]{2}:|fe80:|localhost$)/i;
type DescribedNode = Omit<MediaNode, "nodeId" | "bootId">;

export interface StatusOptions {
  configuration: ConfigurationService;
  residency: MediaResidency;
  /** Replaces the request to the media service, for tests of this file alone. */
  describe?: (url: string, secret: string, timeoutMs: number) => Promise<DescribedNode>;
  /** Replaces asking a STUN or TURN server, for tests of this file alone. */
  probe?: typeof probeIceServer;
}

export function rtcStatus({ configuration, residency, describe, probe = probeIceServer }: StatusOptions) {
  async function provider(): Promise<RtcProviderDescription> {
    const id = await configuration.value<string>("rtc.provider") ?? "mediasoup";
    return rtcProviders.find((entry) => entry.id === id) ?? rtcProviders[0];
  }
  async function deployment() {
    const url = await configuration.value<string>("rtc.mediaUrl");
    const secret = await configuration.secret("rtc.mediaSecret");
    const grantKey = await configuration.secret("rtc.grantKey");
    const turn = await configuration.value<string[]>("rtc.turnUrls", relayInstallation) ?? [];
    const turnSecret = await configuration.secret("rtc.turnSecret", relayInstallation);
    const timeoutMs = ((await configuration.value<number>("rtc.mediaTimeoutSeconds")) ?? 5) * 1000;
    const credentialSeconds = (await configuration.value<number>("rtc.turnCredentialSeconds", relayInstallation)) ?? CALL_DEFAULTS.turnCredentialSeconds;
    return {
      url, secret, timeoutMs, turn, turnSecret: Boolean(turnSecret), turnKey: turnSecret, credentialSeconds,
      secretOk: Boolean(secret && Buffer.byteLength(secret) >= SECRET_BYTES),
      grantKeyOk: Boolean(grantKey && Buffer.byteLength(grantKey) >= 32),
    };
  }

  /** Whether a call joined now would carry media, and why not, as the join would answer it. */
  async function media(context: ExecutionContext) {
    const settings = await deployment();
    const region = await residency.region();
    if (!settings.url) return { state: "not_configured" as const, reason: "This workspace has no media service: calls ring and people join them, without audio or video." };
    if (!settings.secretOk || !settings.grantKeyOk) return { state: "not_configured" as const, reason: "The media service is not completely set up: an administrator can see what is missing in Admin › Apps › Calls." };
    const refused = await residency.refusal(context, undefined, false);
    if (refused) return { ...refused, ...(region ? { region } : {}) };
    return { state: "ready" as const, ...(region ? { region } : {}) };
  }

  async function service(context: ExecutionContext) {
    const settings = await deployment();
    return {
      provider: await provider(),
      media: await media(context),
      // Devices are given what can be used: STUN as it is, TURN only with the secret its credentials are made with.
      turn: { configured: settings.turn.length > 0, delivered: settings.turn.length > 0 && (settings.turnSecret || !settings.turn.some((url) => parseIceUrl(url)?.relay)) },
      defaults: { screenSharing: await configuration.value<string>("rtc.screenSharing", placesOf(context.workspace)) ?? "everyone" },
    };
  }

  async function check(context: ExecutionContext): Promise<{ provider: RtcProviderDescription; checks: DeploymentCheck[]; node?: unknown }> {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only administrators check how calls are set up.");
    const settings = await deployment();
    const chosen = await provider();
    const checks: DeploymentCheck[] = [];
    const add = (id: string, state: CheckState, affects: DeploymentCheck["affects"], message: string) => checks.push({ id, state, affects, message });
    add("provider", "ok", "business", `Calls are bound to ${chosen.name}, on the workspace's signaling protocol ${chosen.protocols.signaling} and media protocol ${chosen.protocols.media}. ${chosen.interoperation.length ? `Outside clients that can join: ${chosen.interoperation.join(", ")}.` : "No outside client can join its calls: not Matrix clients, SIP or the telephone network."}`);

    let node: DescribedNode | undefined;
    if (!settings.url) {
      add("media", "degraded", "display", "No media service is set (WORKSPACE_RTC_MEDIA_URL and WORKSPACE_RTC_MEDIA_SECRET): calls ring and people join them, without audio or video.");
    } else if (!settings.secretOk) {
      add("media", "failed", "business", `The media service's secret is missing or shorter than ${SECRET_BYTES} bytes (WORKSPACE_RTC_MEDIA_SECRET): no call can have audio or video.`);
    } else {
      try {
        node = await (describe ?? defaultDescribe)(settings.url, settings.secret!, settings.timeoutMs);
        if (node.protocol !== MEDIA_RPC.version) add("media", "failed", "business", `The media service speaks protocol ${node.protocol}, and this workspace speaks ${MEDIA_RPC.version}.`);
        else add("media", "ok", "business", `The media service answers, signed with the secret: ${node.engine.name} ${node.engine.version}, ${node.rooms} rooms now, ${node.capacity.workers} workers of ${node.capacity.consumersPerWorker} consumers each.`);
      } catch (error) {
        const refused = error instanceof MediaServiceError && error.code === "unauthenticated";
        add("media", "failed", "business", refused ? "The media service refused the workspace's secret: both must be set to the same one." : "The media service did not answer in time, or not with the workspace's secret. People stay in their calls without audio or video until it does.");
      }
    }
    if (settings.url) add("grantKey", settings.grantKeyOk ? "ok" : "failed", "business", settings.grantKeyOk
      ? "Join grants are signed with the deployment's key, the same on every server of the workspace."
      : "No join grant key of at least 32 bytes is set (WORKSPACE_RTC_GRANT_KEY): no device is given access to a call's media.");

    // Without the region module there is no residency policy to hold the media to, and nothing to say about it.
    if (settings.url && residency.enforced) {
      const where = await residency.region();
      const refused = await residency.refusal(context, undefined, false);
      if (refused) add("region", "failed", "business", refused.reason);
      else if (!where) add("region", "degraded", "business", "The media service's region is not declared (WORKSPACE_RTC_MEDIA_REGION). An organization whose policy limits where its data is processed gets calls without audio or video.");
      else add("region", "ok", "business", `The media service is declared in ${where}, where your organization allows its data to be processed.`);
    }

    // Where browsers reach the media, and whether the media stops when the workspace is gone (RTC-025, RTC-033).
    if (node) {
      const network = node.network;
      if (!network) add("network", "degraded", "display", "The media service does not say where browsers reach its media ports, so this cannot be checked. Its ports must be open to people in calls, UDP first and TCP as the fallback.");
      else {
        const ports = network.ports.first === network.ports.last ? `port ${network.ports.first}` : `ports ${network.ports.first} to ${network.ports.last}`;
        const open = `${network.protocols.map((protocol) => protocol.toUpperCase()).join(" and ")} ${ports}${network.webRtcServer ? ", a port per worker" : ", a port per connection"}`;
        const inside = network.addresses.filter((address) => PRIVATE.test(address));
        if (!network.addresses.length) add("network", "degraded", "display", `The media service listens on every address and announces none (WORKSPACE_RTC_ANNOUNCED_ADDRESS): browsers are told its own addresses, which those outside its network may not reach. Open ${open}.`);
        else if (inside.length === network.addresses.length) add("network", "degraded", "display", `The media service announces ${inside.join(", ")}, an address only its own network reaches: people elsewhere get no audio or video unless TURN relays it. Announce its public address (WORKSPACE_RTC_ANNOUNCED_ADDRESS) and open ${open}.`);
        else add("network", "ok", "display", `Browsers reach the media at ${network.addresses.join(", ")} on ${open}: these must be open in the firewall.`);
      }
      add("lease", node.leases ? "ok" : "degraded", "display", node.leases
        ? `The media service stops a device's media when the workspace has not renewed it for ${(await configuration.value<number>("rtc.mediaLeaseSeconds")) ?? CALL_DEFAULTS.leaseSeconds} seconds: someone removed loses audio and video within that time even when the workspace cannot reach the service.`
        : "The media service does not say it enforces the media authorization lease: when the workspace cannot reach it, someone removed from a call keeps their audio and video until it can.");
    }

    const parsed = settings.turn.map((address) => ({ address, parsed: parseIceUrl(address) }));
    const invalid = parsed.filter((entry) => !entry.parsed).map((entry) => entry.address);
    const relays = parsed.flatMap((entry) => entry.parsed?.relay ? [entry.parsed] : []);
    const lifetime = settings.credentialSeconds >= 3600 ? `${Math.round(settings.credentialSeconds / 3600)} hours` : `${Math.round(settings.credentialSeconds / 60)} minutes`;
    if (invalid.length) add("turn", "failed", "business", `These are not STUN or TURN addresses: ${invalid.join(", ")}.`);
    else if (relays.length && !settings.turnSecret) add("turn", "failed", "business", "TURN servers are set without the secret their short-lived credentials are made with (WORKSPACE_RTC_TURN_SECRET).");
    else if (!settings.turn.length) add("turn", "degraded", "display", "No STUN or TURN server is set (WORKSPACE_RTC_TURN_URLS): a device on a network that blocks UDP cannot reach the media.");
    else if (!relays.length) add("turn", "degraded", "display", "Only STUN servers are set: STUN finds a device's address and relays nothing, so a device on a network that blocks UDP cannot reach the media. Add a TURN server over TCP or TLS.");
    else if (!relays.some((relay) => relay.transport !== "udp")) add("turn", "degraded", "display", `TURN is set only over UDP: a network that lets only TCP or TLS out cannot reach the media. Add turn:…?transport=tcp or turns:…. Devices get credentials that last ${lifetime}.`);
    else add("turn", "ok", "display", `Devices get the STUN and TURN servers with a TURN credential of their own that lasts ${lifetime}, made again when they restart their connection; TURN is reachable over TCP or TLS too.`);

    // Each address asked as a browser would, so that what is blocked is located, not guessed (RAT-16).
    if (settings.turn.length && !invalid.length) {
      const probes = await Promise.all(settings.turn.map((address) => probe(address, { secret: settings.turnKey, timeoutMs: settings.timeoutMs })));
      const said = (entry: IceProbe) => `${entry.url}: ${entry.detail}`;
      const working = probes.filter((entry) => entry.ok), relaying = working.filter((entry) => entry.relay);
      const state: CheckState = working.length === probes.length ? "ok" : relays.length && !relaying.length ? "failed" : "degraded";
      add("relay", state, "display", probes.map(said).join(" "));
    }
    return { provider: chosen, checks, ...(node ? { node: { engine: node.engine, protocol: node.protocol, rooms: node.rooms, consumers: node.consumers, capacity: node.capacity, leases: node.leases === true } } : {}) };
  }

  return { service, check, media };
}

async function defaultDescribe(url: string, secret: string, timeoutMs: number) {
  return mediaServiceClient({ url, secret, timeoutMs }).call("node.describe", {});
}

const reads = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, openWorld: false, kind: "query", effect: "none", idempotent: true, execution: "inline" } as const;
const mediaSchema = {
  type: "object", required: ["state"],
  properties: {
    state: { enum: ["ready", "not_configured", "unavailable"], description: "ready: a call joined now carries audio and video. Otherwise people still join calls, without media, and reason says why." },
    reason: { type: "string" },
    region: { type: "string", description: "The region the media service is declared in, when it is." },
  },
} as const;
const checkSchema = {
  type: "object", required: ["id", "state", "affects", "message"],
  properties: {
    id: { enum: ["provider", "media", "grantKey", "region", "network", "lease", "turn", "relay"] },
    state: { enum: ["ok", "degraded", "failed"] },
    affects: { enum: ["display", "business"], description: "display: people get less, such as calls without media; business: work that should go on does not." },
    message: { type: "string" },
  },
} as const;

export function statusCapabilities(status: ReturnType<typeof rtcStatus>): Capability[] {
  const get: Capability = {
    definition: {
      ...reads, id: "rtc.service.get", version: 1, module: "rtc",
      acts: [{ act: "read", resource: "workspace.module" }],
      description: "Answers what calls can do for your organization now: the media provider they are bound to and the outside clients it declares (none: only the workspace's own), whether a call joined now would carry audio and video and why not, whether STUN and TURN servers are set and given to devices with short-lived credentials, and the organization's defaults for new calls. Calls turned off for the organization are refused as not_enabled.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["provider", "media", "turn", "defaults"],
        properties: {
          provider: providerSchema, media: mediaSchema,
          turn: { type: "object", required: ["configured", "delivered"], properties: { configured: { type: "boolean" }, delivered: { type: "boolean", description: "Whether devices joining a call are given the servers, each TURN server with a credential of their own that expires." } } },
          defaults: { type: "object", required: ["screenSharing"], properties: { screenSharing: { enum: ["everyone", "hosts"] } } },
        },
      },
    },
    run: (_input, context) => status.service(context),
  };
  const check: Capability = {
    definition: {
      ...reads, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, id: "rtc.deployment.check", version: 1, module: "rtc",
      acts: [{ act: "read", resource: "workspace.deployment", reaches: ["outside"] }],
      description: "Checks how calls are set up, for an administrator: the provider, whether the media service answers with the workspace's secret and the protocol it speaks, the join grant key, the media service's region against the organization's residency policy, where browsers reach its media ports and whether it enforces the media authorization lease, and the STUN and TURN servers, each asked over UDP, TCP or TLS as a browser would, with a TURN credential made as a device's is. Each check says ok, degraded or failed, and whether it affects only what people get or stops work. Never answers the media service's address or a secret.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["provider", "checks"],
        properties: {
          provider: providerSchema, checks: { type: "array", items: checkSchema },
          node: { type: "object", description: "What the media service said of itself, when it answered.", properties: {
            engine: { type: "object", properties: { name: { type: "string" }, version: { type: "string" } } }, protocol: { type: "integer" },
            rooms: { type: "integer" }, consumers: { type: "integer" }, leases: { type: "boolean" },
            capacity: { type: "object", properties: { workers: { type: "integer" }, consumersPerWorker: { type: "integer" } } },
          } },
        },
      },
    },
    run: (_input, context) => status.check(context),
  };
  return [get, check];
}
