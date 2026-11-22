import { createHash, randomBytes } from "node:crypto";
import { API } from "@open-workspace/core/api";
import { CALL_RESOURCE, hosts, LOBBY_RESOURCE } from "@open-workspace/core/call";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CALLS } from "@open-workspace/server-core/calls";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { rtcCapabilities } from "./capabilities.ts";
import { rtcEvents, rtcSettings } from "./definitions.ts";
import { httpMedia } from "./media.ts";
import { RTC_REPOSITORY } from "./repository.ts";
import { createCallService, type CallLimits } from "./service.ts";
import { createSignaling } from "./signaling.ts";
import { iceServersFor } from "./turn.ts";

/*
 * Calls that Chat and Meet share (R1 to R4; docs/requirements-rtc-meet.md). The control plane runs here, in the API:
 * calls and their state, admission by the rules of what each call was started from, the join grants, the signaling
 * gateway, and the timers. The media is forwarded by the optional media service (services/media), reached by URL;
 * without it calls still ring, admit and end, and say that they carry no audio or video (RTC-059).
 *
 * Other modules reach calls through the CALLS port (platform/server-core/src/calls.ts); programs through the
 * capabilities; the page and the native apps through the capabilities and the signaling protocol of the core.
 */
export const rtc: ServerModule = {
  manifest: {
    id: "rtc", version: "0.1.0", platform: PLATFORM_API,
    requires: [RTC_REPOSITORY, CONFIGURATION], optional: [EVENTS, MEMBERSHIPS, AUTHORIZATION], provides: [CALLS],
    configuration: rtcSettings, events: rtcEvents,
  },
  async start({ app, http, config, identify, isOn, allow }, services) {
    const repository = services.get(RTC_REPOSITORY);
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const memberships = services.find(MEMBERSHIPS);
    const authorization = services.find(AUTHORIZATION);
    // In the end-to-end tests the server's log is not shown: the last errors are kept for the test hook to tell.
    const recent: string[] = [];
    const log = (error: unknown) => {
      app.log.error(error);
      if (!config.testing) return;
      recent.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      if (recent.length > 40) recent.shift();
    };

    const keyed = await configuration.secret("rtc.grantKey");
    const grantKey = keyed ? createHash("sha256").update(keyed).digest() : randomBytes(32);
    // In the end-to-end tests only: the media service the tests start for themselves, on a port of their choosing.
    let testingMedia: { url: string; secret: string } | undefined;
    const media = httpMedia({
      async settings() {
        if (testingMedia) return testingMedia;
        const url = await configuration.value<string>("rtc.mediaUrl");
        const secret = await configuration.secret("rtc.mediaSecret");
        return url && secret ? { url, secret } : undefined;
      },
    });
    const number = async (key: string, workspace: string) => Number(await configuration.value<number>(key, placesOf(workspace)));
    const limits = async (workspace: string): Promise<CallLimits> => ({
      participants: await number("rtc.participants", workspace), ringSeconds: await number("rtc.ringSeconds", workspace),
      emptyGraceSeconds: await number("rtc.emptyGraceSeconds", workspace), reconnectGraceSeconds: await number("rtc.reconnectGraceSeconds", workspace),
      seatsPerAccount: await number("rtc.seatsPerAccount", workspace), joinGrantSeconds: await number("rtc.joinGrantSeconds", workspace),
    });
    const iceUrls = async () => await configuration.value<string[]>("rtc.turnUrls") ?? [];
    const service = createCallService({
      repository, media, events, memberships, limits, grantKey, log,
      async iceServers(user) {
        const seconds = await configuration.value<number>("rtc.turnCredentialSeconds") ?? 86_400;
        return iceServersFor(await iceUrls(), await configuration.secret("rtc.turnSecret"), user, Date.now() + seconds * 1000);
      },
    });
    services.provide(CALLS, service);

    // Who may read a call, for the live channel and anyone who asks authorization: its participants and invitees; its
    // waiting room, its hosts (RTC-021). Someone removed reads neither.
    authorization?.register({
      type: CALL_RESOURCE,
      async resolve(workspace, ids, context) {
        const placements = new Map<string, Placement>();
        for (const id of ids) {
          const call = await repository.call(workspace, id);
          if (!call) continue;
          const participant = await repository.participantOf(workspace, id, context.actor.id);
          const invited = (await repository.invitations(workspace, id)).some((entry) => entry.invitee === context.actor.id && entry.state === "offered");
          if ((participant && participant.admission !== "removed") || invited) placements.set(id, { owner: call.createdBy, parents: [], boundary: { id, role: "viewer" } });
        }
        return placements;
      },
    });
    authorization?.register({
      type: LOBBY_RESOURCE,
      async resolve(workspace, ids, context) {
        const placements = new Map<string, Placement>();
        for (const id of ids) {
          const participant = await repository.participantOf(workspace, id, context.actor.id);
          if (participant?.admission === "admitted" && hosts(participant.role)) placements.set(id, { owner: participant.user, parents: [], boundary: { id, role: "viewer" } });
        }
        return placements;
      },
    });

    const signaling = createSignaling({
      service, grantKey, identify, isOn, log, ...(config.testing ? { refused: (method: string, code: string, message: string) => log(`${method} refused (${code}): ${message}`) } : {}), page: config.url && URL.canParse(config.url) ? new URL(config.url).origin : undefined,
      leaseSeconds: async () => await configuration.value<number>("rtc.leaseSeconds") ?? 5,
    });
    http.on("upgrade", (request, socket, head) => { signaling.upgrade(request, socket, head); });
    const stopTimers = service.timers(config.testing ? 250 : 1_000);

    if (config.testing) {
      app.post(`${API}/testing/rtc/media`, { preHandler: allow("write"), schema: { hide: true } }, async (request, reply) => {
        const body = request.body as { url?: string; secret?: string } | undefined;
        testingMedia = body?.url && body.secret ? { url: body.url, secret: body.secret } : undefined;
        return reply.code(204).send();
      });
      app.get(`${API}/testing/rtc/sessions`, { preHandler: allow("read"), schema: { hide: true } }, async (request) =>
        ({ open: signaling.open((request.query as { call?: string }).call), errors: recent }));
    }

    return {
      capabilities: rtcCapabilities(service, {
        health: () => media.health(), iceUrls, turnSecret: async () => Boolean(await configuration.secret("rtc.turnSecret")),
      }),
      async notes() {
        return await media.settings() ? [] : ["Calls carry no audio or video until a media service is set up: start services/media and set WORKSPACE_RTC_MEDIA_URL and WORKSPACE_RTC_MEDIA_SECRET."];
      },
      close() {
        stopTimers();
        signaling.close();
      },
    };
  },
};
