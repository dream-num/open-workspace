import { administrationLeftOut } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MEDIA_RPC } from "@open-workspace/core/media-service";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { MediaServiceError, mediaServiceClient } from "./media-client.ts";
import { providerSchema, rtcProviders, type RtcProviderDescription } from "./providers.ts";
import type { MediaResidency } from "./residency.ts";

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
const TURN_SCHEMES = /^(stun|stuns|turn|turns):[^\s/?#]+(:\d{1,5})?(\?transport=(udp|tcp))?$/i;

export interface StatusOptions {
  configuration: ConfigurationService;
  residency: MediaResidency;
  /** Replaces the request to the media service, for tests of this file alone. */
  describe?: (url: string, secret: string, timeoutMs: number) => Promise<{ protocol: number; engine: { name: string; version: string }; rooms: number; consumers: number; capacity: { workers: number; consumersPerWorker: number } }>;
}

export function rtcStatus({ configuration, residency, describe }: StatusOptions) {
  async function provider(): Promise<RtcProviderDescription> {
    const id = await configuration.value<string>("rtc.provider") ?? "mediasoup";
    return rtcProviders.find((entry) => entry.id === id) ?? rtcProviders[0];
  }
  async function deployment() {
    const url = await configuration.value<string>("rtc.mediaUrl");
    const secret = await configuration.secret("rtc.mediaSecret");
    const grantKey = await configuration.secret("rtc.grantKey");
    const turn = await configuration.value<string[]>("rtc.turnUrls") ?? [];
    const turnSecret = await configuration.secret("rtc.turnSecret");
    const timeoutMs = ((await configuration.value<number>("rtc.mediaTimeoutSeconds")) ?? 5) * 1000;
    return {
      url, secret, timeoutMs, turn, turnSecret: Boolean(turnSecret),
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
      turn: { configured: settings.turn.length > 0, delivered: false },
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

    let node: Awaited<ReturnType<NonNullable<StatusOptions["describe"]>>> | undefined;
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

    const invalid = settings.turn.filter((address) => !TURN_SCHEMES.test(address));
    const relays = settings.turn.filter((address) => /^turns?:/i.test(address));
    if (invalid.length) add("turn", "failed", "business", `These are not STUN or TURN addresses: ${invalid.join(", ")}.`);
    else if (relays.length && !settings.turnSecret) add("turn", "failed", "business", "TURN servers are set without the secret their short-lived credentials are made with (WORKSPACE_RTC_TURN_SECRET).");
    else if (!settings.turn.length) add("turn", "degraded", "display", "No STUN or TURN server is set (WORKSPACE_RTC_TURN_URLS): a device on a network that blocks UDP cannot reach the media.");
    else add("turn", "degraded", "display", "STUN and TURN servers are set. Devices are not given them yet: that comes with network recovery (R4), so a network that blocks UDP still cannot reach the media.");
    return { provider: chosen, checks, ...(node ? { node: { engine: node.engine, protocol: node.protocol, rooms: node.rooms, consumers: node.consumers, capacity: node.capacity } } : {}) };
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
    id: { enum: ["provider", "media", "grantKey", "region", "turn"] },
    state: { enum: ["ok", "degraded", "failed"] },
    affects: { enum: ["display", "business"], description: "display: people get less, such as calls without media; business: work that should go on does not." },
    message: { type: "string" },
  },
} as const;

export function statusCapabilities(status: ReturnType<typeof rtcStatus>): Capability[] {
  const get: Capability = {
    definition: {
      ...reads, id: "rtc.service.get", version: 1, module: "rtc",
      description: "Answers what calls can do for your organization now: the media provider they are bound to and the outside clients it declares (none: only the workspace's own), whether a call joined now would carry audio and video and why not, whether STUN and TURN servers are set, and the organization's defaults for new calls. Calls turned off for the organization are refused as not_enabled.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["provider", "media", "turn", "defaults"],
        properties: {
          provider: providerSchema, media: mediaSchema,
          turn: { type: "object", required: ["configured", "delivered"], properties: { configured: { type: "boolean" }, delivered: { type: "boolean", description: "Whether devices are given the servers with their credentials; not yet (R4)." } } },
          defaults: { type: "object", required: ["screenSharing"], properties: { screenSharing: { enum: ["everyone", "hosts"] } } },
        },
      },
    },
    run: (_input, context) => status.service(context),
  };
  const check: Capability = {
    definition: {
      ...reads, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, id: "rtc.deployment.check", version: 1, module: "rtc",
      description: "Checks how calls are set up, for an administrator: the provider, whether the media service answers with the workspace's secret and the protocol it speaks, the join grant key, the media service's region against the organization's residency policy, and the STUN and TURN servers. Each check says ok, degraded or failed, and whether it affects only what people get or stops work. Never answers an address or a secret.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["provider", "checks"],
        properties: {
          provider: providerSchema, checks: { type: "array", items: checkSchema },
          node: { type: "object", description: "What the media service said of itself, when it answered.", properties: {
            engine: { type: "object", properties: { name: { type: "string" }, version: { type: "string" } } }, protocol: { type: "integer" },
            rooms: { type: "integer" }, consumers: { type: "integer" },
            capacity: { type: "object", properties: { workers: { type: "integer" }, consumersPerWorker: { type: "integer" } } },
          } },
        },
      },
    },
    run: (_input, context) => status.check(context),
  };
  return [get, check];
}
