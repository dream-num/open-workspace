import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { MediaNode, MediaRtpCapabilities } from "@open-workspace/core/media-service";
import { MEDIA_RPC, mediaRpcSigningText } from "@open-workspace/core/media-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { Calls } from "@open-workspace/server-core/calls";
import { CALLS } from "@open-workspace/server-core/calls";
import type { ServerModule } from "@open-workspace/server-core/module";
import { PLATFORM_API } from "@open-workspace/server-core/module";
import { signalingClient } from "../rtc-media.testing.ts";
import { accountsServer } from "../testing.ts";
import { installed } from "../server.ts";

/*
 * A call through the workspace against the project's own media service (R3; RTC-003, RTC-061; RAT-10, RAT-13 and
 * RAT-14 once more, with mediasoup behind the RPC): services/media is started as the process it is, with its own
 * dependencies, and the workspace is given its address and the shared secret, as a deployment does.
 *
 * No browser connects, so no DTLS handshake happens and no packet is forwarded: what is shown is that the workspace
 * and the real service agree on the RPC, its signatures, the order of negotiation, the ownership of objects and the
 * codecs. Skipped where the service is not installed: `pnpm --dir services/media install --frozen-lockfile` fetches mediasoup with its prebuilt worker.
 */

const service = fileURLToPath(new URL("../../../../services/media/", import.meta.url));
const installedService = existsSync(service + "node_modules/mediasoup/worker/out/Release/mediasoup-worker");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function mediaService(context: TestContext, secret: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", service + "main.ts"], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_WORKERS: "1", WORKSPACE_RTC_LISTEN_IP: "127.0.0.1",
      WORKSPACE_RTC_PORTS: String(45000 + Math.floor(Math.random() * 2000)) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); }));
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /listens on port (\d+)/.exec(chunk.toString()); if (found) resolve(`http://127.0.0.1:${found[1]}`); });
    child.once("exit", (code) => reject(new Error(`The media service stopped with ${code}.`)));
  });
  /** A request signed as the workspace signs its own, for what only the service can say. */
  async function ask<T>(method: string, input: object, withSecret = secret) {
    const body = JSON.stringify(input), timestamp = String(Date.now()), nonce = randomBytes(18).toString("base64url");
    const signature = createHmac("sha256", withSecret).update(mediaRpcSigningText({ direction: "request", method, timestamp, nonce, bodySha256: sha256(body) })).digest("base64url");
    const response = await fetch(`${url}/rpc/${method}`, { method: "POST", body, headers: { [MEDIA_RPC.headers.timestamp]: timestamp, [MEDIA_RPC.headers.nonce]: nonce, [MEDIA_RPC.headers.signature]: signature } });
    return { status: response.status, body: await response.json() as T };
  }
  return { url, ask };
}

const dtls = { role: "client", fingerprints: [{ algorithm: "sha-256", value: Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0").toUpperCase()).join(":") }] };
const opus = { mid: "0", codecs: [{ mimeType: "audio/opus", payloadType: 111, clockRate: 48000, channels: 2, parameters: { minptime: 10, useinbandfec: 1 } }], encodings: [{ ssrc: 11111111 }], rtcp: { cname: "ada" } };
const h264 = {
  mid: "1", encodings: [{ ssrc: 22222222, rtx: { ssrc: 22222223 } }], rtcp: { cname: "ada" },
  codecs: [
    { mimeType: "video/H264", payloadType: 102, clockRate: 90000, parameters: { "packetization-mode": 1, "profile-level-id": "42e01f", "level-asymmetry-allowed": 1 }, rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }] },
    { mimeType: "video/rtx", payloadType: 103, clockRate: 90000, parameters: { apt: 102 } },
  ],
};
/** A device that has the router's codecs except those named. */
const without = (router: MediaRtpCapabilities, ...mimes: string[]): MediaRtpCapabilities => {
  const gone = (router.codecs ?? []).filter((codec) => mimes.includes(codec.mimeType)).map((codec) => codec.preferredPayloadType);
  return { ...router, codecs: (router.codecs ?? []).filter((codec) => !mimes.includes(codec.mimeType) && !gone.includes(codec.parameters?.apt)) };
};

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a call is negotiated through the workspace against the real media service (RTC-003, RTC-061)`, { skip: installedService ? false : "services/media is not installed" }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaService(t, secret);
  let calls!: Calls;
  const fixture: ServerModule = {
    manifest: { id: "mediafixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      calls.origin({ type: "mediafixture.room", admit: async (ctx) => ({ outcome: "admit", role: ctx.actor.id === "ada" ? "host" : "participant", source: "room.member", reason: "A member of the room" }) });
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-rtc-media-tests", WORKSPACE_MODULES: "organization,authorization,rtc,mediafixture",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const starter: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID() };
  const call = await calls.start(starter, { mode: "meeting", origin: { type: "mediafixture.room", id: "room" }, operationId: randomUUID() });
  async function enter(id: string) {
    const headers = await app.person(id, "member");
    const joined = (await app.capability("rtc.call.join", { call: call.id }, headers)).body as JoinAnswer;
    assert.equal(joined.media?.state, "ready", JSON.stringify(joined));
    const client = await signalingClient(t, port, headers, { callId: call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    return { client, joined, snapshot: await client.ok("session.open", { grant: joined.grant! }) };
  }
  const describe = async () => (await media.ask<MediaNode>("node.describe", {})).body;

  // The service refuses whoever does not hold the deployment's secret, before the workspace ever calls it.
  assert.equal((await media.ask("node.describe", {}, randomBytes(32).toString("hex"))).status, 401);
  assert.equal((await fetch(media.url + "/rpc/node.describe", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await describe()).engine.name, "mediasoup");

  const ada = await enter("ada"), bob = await enter("bob");
  const router = ada.snapshot.routerRtpCapabilities;
  assert.deepEqual([...new Set(router.codecs?.map((codec) => codec.mimeType).filter((mime) => mime !== "video/rtx"))], ["audio/opus", "video/VP8", "video/H264"]);
  assert.deepEqual([(await describe()).rooms, (await app.database.rtc.binding("default", call.id))?.state], [1, "ready"]);

  // The order mediasoup needs, as the workspace enforces it before the service is asked and the service once more.
  const send = (await ada.client.ok("transport.create", { direction: "send" })).transport;
  assert.ok(Array.isArray(send.iceCandidates) && send.iceCandidates.length >= 1 && Array.isArray(send.dtlsParameters.fingerprints) && send.iceParameters.usernameFragment, "what a browser needs to connect");
  await ada.client.refused("producer.create", { transport: send.id, source: "microphone", rtpParameters: opus }, "conflict", "out_of_order");
  await ada.client.refused("transport.connect", { transport: send.id, dtlsParameters: { role: "client" } }, "invalid_input", "invalid_message");
  await ada.client.ok("transport.connect", { transport: send.id, dtlsParameters: dtls });
  const operationId = randomUUID();
  const mic = (await ada.client.ok("producer.create", { transport: send.id, source: "microphone", rtpParameters: opus }, { operationId })).producer;
  assert.equal((await ada.client.ok("producer.create", { transport: send.id, source: "microphone", rtpParameters: opus }, { operationId })).producer, mic);
  const camera = (await ada.client.ok("producer.create", { transport: send.id, source: "camera", rtpParameters: h264 })).producer;
  await ada.client.refused("producer.create", { transport: send.id, source: "screen-audio", rtpParameters: { ...opus, mid: "3", codecs: [{ mimeType: "audio/PCMU", payloadType: 0, clockRate: 8000 }], encodings: [{ ssrc: 44444444 }] } }, "invalid_input", "invalid_message");

  // Bob's device has no H.264: he hears Ada, and is told why he does not see her.
  const recv = (await bob.client.ok("transport.create", { direction: "recv", rtpCapabilities: without(router, "video/H264") })).transport;
  await bob.client.change("producer.added", (change) => change.producer.id === camera);
  const heard = (await bob.client.ok("consumer.create", { transport: recv.id, producer: mic })).consumer;
  assert.deepEqual([heard.kind, heard.paused, heard.rtpParameters.codecs?.[0]?.mimeType], ["audio", true, "audio/opus"]);
  await bob.client.refused("consumer.create", { transport: recv.id, producer: camera }, "unsupported", "unsupported_codec");
  await bob.client.refused("consumer.resume", { consumer: heard.id }, "conflict", "out_of_order");
  await bob.client.ok("transport.connect", { transport: recv.id, dtlsParameters: dtls });
  await bob.client.ok("consumer.resume", { consumer: heard.id });
  await bob.client.refused("producer.pause", { producer: mic }, "not_found");
  assert.ok((await ada.client.ok("transport.restartIce", { transport: send.id })).iceParameters.usernameFragment);
  assert.equal((await describe()).consumers, 1);

  // The host stops her own camera for nobody; she ends the call, and the room is gone at the service.
  await ada.client.ok("producer.close", { producer: camera });
  assert.equal((await app.capability("rtc.call.end", { call: call.id }, await app.person("ada", "member"))).status, 200);
  for (let tries = 0; tries < 100 && (await describe()).rooms; tries++) await wait(50);
  assert.deepEqual([(await describe()).rooms, (await app.database.rtc.binding("default", call.id))?.state], [0, "closed"]);
});
