import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { device, dtls, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer } from "./testing.ts";

/*
 * Joining a meeting where the deployment has a media service (R3; RTC-009, RTC-023): Meet's own join answers the grant
 * and the signaling route of the call it holds, as the page uses them, and the grant is the one-use credential it is
 * everywhere else.
 */
for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a meeting's join answers a one-use grant, and its people negotiate media in the meeting's call`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret);
  const app = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,rtc,meet", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-meet-media-tests",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const host = await app.person("host", "member"), member = await app.person("member", "member"), outsider = await app.person("outsider", "member");
  const { code } = (await app.capability("meet.meeting.create", {}, host)).body.meeting;
  const catalog = (await app.call("GET", "/workspace-api/capabilities", undefined, host)).body as { id: string; oneTimeResult?: boolean }[];
  assert.equal(catalog.find(entry => entry.id === "meet.session.join")?.oneTimeResult, true);

  async function enter(who: typeof host) {
    const answer = await app.capability("meet.session.join", { code, clientKind: "page" }, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const join = answer.body.join as JoinAnswer;
    assert.deepEqual([join.media.state, typeof join.grant, join.signaling], ["ready", "string", "/workspace-api/rtc/signaling"]);
    const client = await signalingClient(t, port, who, { callId: join.call.id, endpointId: join.endpoint!, mediaEpoch: join.call.mediaEpoch });
    return { join, client, snapshot: await client.ok("session.open", { grant: join.grant! }) };
  }
  const first = await enter(host), second = await enter(member);
  assert.equal(first.join.call.id, second.join.call.id, "the meeting has one call");
  assert.equal(media.count("room.create"), 1, "and the call one room");
  assert.deepEqual([first.snapshot.you.role, second.snapshot.you.role], ["host", "participant"]);
  const sending = await first.client.transports(device(opus, vp8)), receiving = await second.client.transports(device(opus, vp8));
  const mic = (await first.client.ok("producer.create", { transport: sending.send, source: "microphone", rtpParameters: track(opus) })).producer;
  const heard = (await second.client.ok("consumer.create", { transport: receiving.recv, producer: mic })).consumer;
  await second.client.ok("transport.connect", { transport: receiving.recv, dtlsParameters: dtls });
  await second.client.ok("consumer.resume", { consumer: heard.id });

  // The grant is not kept with the request: asking again under the same key hands out no copy of it.
  const key = randomUUID();
  const again = { code, endpoint: second.join.endpoint };
  const once = await app.call("POST", "/workspace-api/capabilities/meet.session.join", again, { ...member, "idempotency-key": key });
  assert.deepEqual([once.status, typeof once.body.join.grant], [200, "string"]);
  const repeated = await app.call("POST", "/workspace-api/capabilities/meet.session.join", again, { ...member, "idempotency-key": key });
  assert.deepEqual([repeated.status, repeated.body.code, JSON.stringify(repeated.body).includes(once.body.join.grant)], [409, "conflict", false]);
  // Someone the meeting's host never let in holds no grant of its call, and one of another person's opens nothing for them.
  const stranger = await signalingClient(t, port, outsider, { callId: first.join.call.id, endpointId: second.join.endpoint!, mediaEpoch: 1 });
  await stranger.refused("session.open", { grant: once.body.join.grant }, "forbidden");

  // The host ends the meeting's call for everyone: the sessions end, and the room is closed at the media service.
  assert.equal((await app.capability("rtc.call.end", { call: first.join.call.id }, host)).status, 200);
  assert.equal((await second.client.ended()).error.reason, "stale_session");
  for (let tries = 0; tries < 100 && media.room(first.join.call.id); tries++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(media.room(first.join.call.id), undefined);
});
