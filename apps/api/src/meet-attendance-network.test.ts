import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AttendanceRow } from "@open-workspace/core/call-attendance";
import type { JoinAnswer } from "@open-workspace/core/call";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { mediaStandIn, signalingClient } from "./rtc-media.testing.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a signaling disconnect and resume leave the missing time out of Meet attendance", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret);
  const app = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,rtc,meet", WORKSPACE_RTC_GRANT_KEY: secret,
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
  if (pg) t.after(() => pg.stop());
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const host = await app.person("Host", "member"), member = await app.person("Member", "member");
  const ok = async (id: string, input: object, who = host) => {
    const response = await app.capability(id, input, who);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const { meeting } = await ok("meet.meeting.create", {});
  const { join: { call: { id: call } } } = await ok("meet.session.join", { code: meeting.code });
  const selection = { meeting: meeting.id, call };
  await ok("meet.attendance.set", { ...selection, expectedVersion: 0, enabled: true });
  async function connect(endpoint?: string) {
    const { join } = await ok("meet.session.join", { code: meeting.code, endpoint }, member) as { join: JoinAnswer };
    assert.equal(join.media.state, "ready");
    assert.ok(join.endpoint && join.grant);
    const client = await signalingClient(t, port, member, { callId: call, endpointId: join.endpoint, mediaEpoch: join.call.mediaEpoch });
    await client.ok("session.open", { grant: join.grant, ...(endpoint && { resume: true }) });
    return { client, endpoint: join.endpoint };
  }
  const first = await connect();
  first.client.socket.close();
  const seat = () => app.database.rtc.endpoint("default", first.endpoint);
  const deadline = Date.now() + 8000;
  let lost = await seat();
  while (lost?.state !== "reconnecting" && Date.now() < deadline) { await delay(10); lost = await seat(); }
  assert.equal(lost?.state, "reconnecting");
  assert.ok(lost);
  const returned = await connect(first.endpoint);
  assert.equal(returned.endpoint, first.endpoint);
  const joined = await seat();
  assert.equal(joined?.state, "connected");
  assert.ok(joined && joined.seenAt > lost.seenAt);
  await ok("rtc.call.end", { call });
  const final = await seat();
  assert.ok(final?.leftAt);
  const expected = lost.seenAt - lost.createdAt + final.leftAt - joined.seenAt;
  const report = await ok("meet.attendance.get", selection);
  const row = (report.attendees as AttendanceRow[]).find(person => person.user === "Member");
  assert.deepEqual(row, { user: "Member", name: "Member", firstJoinedAt: lost.createdAt, lastLeftAt: final.leftAt, durationMs: expected });
  const events = await app.database.work.outbox.list({ workspace: "default", type: "rtc.endpoint.changed", limit: 100 });
  const reasons = events.map(event => event.data as { endpoint: string; reason: string }).filter(event => event.endpoint === first.endpoint).map(event => event.reason);
  assert.ok(reasons.includes("connection_lost"));
  assert.ok(reasons.includes("returned"));
  assert.ok((await ok("meet.attendance.export", selection)).csv.includes(["Member", "Member", new Date(lost.createdAt).toISOString(), new Date(final.leftAt).toISOString(), expected].join(",")));
});
