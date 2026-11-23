import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { RTC_PERMISSIONS, type RtcPermissions } from "@open-workspace/server-core/call-permissions";
import { CALLS, type Calls } from "@open-workspace/server-core/calls";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { accountsServer } from "./testing.ts";
import { installed } from "./server.ts";

const context = (id: string): ExecutionContext => ({
  workspace: "default", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: direct and group calls, ringing, two-device answers and handover (RAT-03/04/08)`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let calls!: Calls;
  let permissions!: RtcPermissions;
  const roster = new Set(["starter", "grace", "lin"]);
  let cohost = true;
  const fixture: ServerModule = {
    manifest: { id: "meetingfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS, RTC_PERMISSIONS] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      permissions = services.get(RTC_PERMISSIONS);
      calls.origin({ type: "meetingfixture.conversation", async admit(ctx) {
        return { outcome: roster.has(ctx.actor.id) ? "admit" : "deny", role: "participant", source: "conversation.member", reason: "Current conversation membership" };
      } });
      calls.origin({ type: "meetingfixture.meeting", async admit(ctx) {
        return { outcome: "admit", role: ctx.actor.id === "starter" ? "host" : cohost ? "cohost" : "participant",
          source: "meeting.currentRole", reason: "Current meeting role" };
      } });
      return {};
    },
  };
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-rtc-tests", WORKSPACE_MODULES: "organization,authorization,rtc,meetingfixture",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, fixture]);
  if (pg) t.after(() => pg.stop());
  const starter = await app.person("starter", "member");
  const grace = await app.person("grace", "member");
  const lin = await app.person("lin", "member");
  const outsider = await app.person("outsider", "owner");
  const start = (mode: "direct" | "group", invitees: string[], operationId = randomUUID()) => calls.start(context("starter"),
    { mode, invitees, origin: { type: "meetingfixture.conversation", id: "room" }, operationId });
  const get = (who: typeof grace, id: string) => app.capability("rtc.call.get", { call: id }, who);
  const ringing = (who: typeof grace) => app.capability("rtc.call.ringing", {}, who);
  const action = (name: string, who: typeof grace, id: string, options = {}) => app.capability("rtc.call." + name, { call: id, ...options }, who);
  await assert.rejects(start("direct", ["outsider"]), { code: "not_found" });
  assert.deepEqual((await ringing(outsider)).body.invitations, []);
  const key = randomUUID();
  const direct = await start("direct", ["grace"], key);
  assert.equal((await start("direct", ["grace"], key)).id, direct.id);
  assert.deepEqual((await ringing(grace)).body.invitations.map((i: { call: string }) => i.call), [direct.id]);
  assert.deepEqual((await ringing(outsider)).body.invitations, []);
  assert.equal((await get(outsider, direct.id)).status, 404);
  assert.equal((await action("answer", outsider, direct.id, { accept: true })).status, 404);
  const decline = await action("answer", grace, direct.id, { accept: false });
  assert.equal(decline.status, 200, JSON.stringify(decline.body));
  assert.equal(decline.body.call.state, "ended");
  assert.equal((await get(starter, direct.id)).body.invitations[0].state, "declined");
  assert.deepEqual((await ringing(grace)).body.invitations, []);
  const cancelled = await start("direct", ["grace"]);
  assert.equal((await action("leave", starter, cancelled.id)).body.call.state, "ended");
  assert.equal((await get(starter, cancelled.id)).body.invitations[0].state, "cancelled");

  const expired = await start("direct", ["grace"]);
  const [offer] = await app.database.rtc.invitations("default", expired.id);
  await app.database.rtc.putInvitation({ ...offer!, expiresAt: Date.now() - 100 });
  assert.deepEqual((await ringing(grace)).body.invitations, []);
  assert.equal((await action("answer", grace, expired.id, { accept: true })).status, 409);
  for (let i = 0; i < 40 && (await app.database.rtc.call("default", expired.id))?.state !== "ended"; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal((await app.database.rtc.call("default", expired.id))?.endReason, "missed");

  const group = await start("group", ["grace", "lin"]);
  assert.equal((await action("join", starter, group.id)).status, 200);
  const answers = await Promise.all(["phone-page", "page"].map(clientKind => action("answer", grace, group.id, { accept: true, clientKind })));
  assert.deepEqual(answers.map(a => a.status).sort(), [200, 409]);
  const accepted = answers.find(a => a.status === 200)!.body;
  assert.equal(accepted.media.state, "not_configured");
  assert.deepEqual((await ringing(grace)).body.invitations, []);
  assert.equal((await action("answer", lin, group.id, { accept: false })).status, 200);
  assert.equal((await action("join", grace, group.id, { mode: "publish" })).status, 409);
  const listener = await action("join", grace, group.id, { mode: "listen" });
  assert.equal(listener.status, 200);
  const earlierListener = await permissions.issue(context("grace"), group.id, listener.body.endpoint);
  const handed = await action("join", grace, group.id, { mode: "publish", handover: true, endpoint: listener.body.endpoint });
  assert.equal(handed.status, 200);
  assert.equal(handed.body.participant, accepted.participant);
  await assert.rejects(permissions.consume(context("grace"), group.id, handed.body.endpoint, earlierListener), { code: "forbidden" });
  const devices = (await get(grace, group.id)).body.participants.find((p: { id: string }) => p.id === accepted.participant).endpoints;
  assert.deepEqual(devices.filter((e: { mode: string }) => e.mode === "publish").map((e: { id: string }) => e.id), [listener.body.endpoint]);
  assert.equal((await action("join", starter, group.id, { endpoint: listener.body.endpoint })).status, 404);
  const activePublisher = await permissions.issue(context("grace"), group.id, handed.body.endpoint);
  const listenerGrant = await permissions.issue(context("grace"), group.id, accepted.endpoint);
  const listenerClaims = await permissions.consume(context("grace"), group.id, accepted.endpoint, listenerGrant);
  assert.ok(!listenerClaims.actions.includes("media.publishAudio"));
  const restrict = (who: typeof grace, participant: string) => app.capability("rtc.participant.restrict", { call: group.id, participant, stop: ["audio"] }, who);
  assert.equal((await restrict(grace, accepted.participant)).status, 403);
  assert.equal((await restrict(starter, accepted.participant)).status, 200);
  await assert.rejects(permissions.check(context("grace"), group.id, "media.publishAudio"), { code: "forbidden" });
  await assert.rejects(permissions.consume(context("grace"), group.id, handed.body.endpoint, activePublisher), { code: "forbidden" });
  const restricted = await permissions.issue(context("grace"), group.id, handed.body.endpoint);
  const claims = await permissions.consume(context("grace"), group.id, handed.body.endpoint, restricted);
  assert.ok(claims.actions.includes("media.publishVideo"));
  assert.ok(!claims.actions.includes("media.publishAudio"));
  assert.equal((await action("leave", starter, group.id)).body.call.state, "active");
  assert.equal((await action("end", grace, group.id)).status, 403);
  await action("leave", grace, group.id);
  const empty = await app.database.rtc.call("default", group.id);
  assert.ok(empty?.emptySince);
  assert.equal((await action("join", grace, group.id)).body.call.state, "active");
  assert.equal((await app.database.rtc.call("default", group.id))?.emptySince, undefined);
  await action("leave", grace, group.id);
  const vacant = await app.database.rtc.call("default", group.id);
  assert.ok(vacant?.emptySince);
  await app.database.rtc.putCall({ ...vacant, emptySince: Date.now() - 31_000 });
  assert.equal((await action("join", grace, group.id)).status, 409);
  for (let i = 0; i < 40 && (await app.database.rtc.call("default", group.id))?.state !== "ended"; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal((await app.database.rtc.call("default", group.id))?.endReason, "empty");

  const meeting = await calls.start(context("starter"), { mode: "meeting", origin: { type: "meetingfixture.meeting", id: "weekly" } });
  await calls.join(context("starter"), meeting.id);
  await calls.join(context("grace"), meeting.id);
  assert.equal((await permissions.check(context("grace"), meeting.id, "call.end")).role, "cohost");
  assert.equal((await calls.participant(context("grace"), meeting.id))?.role, "cohost");
  cohost = false;
  assert.equal((await calls.participant(context("grace"), meeting.id))?.role, "participant");
  await calls.revisit(context("starter"), meeting.origin);
  const viewed = (await get(grace, meeting.id)).body;
  assert.equal(viewed.you.role, "participant");
  assert.equal(viewed.participants.find((p: { id: string }) => p.id === viewed.you.participant).role, viewed.you.role);
  const hostView = (await get(starter, meeting.id)).body;
  assert.equal(hostView.participants.find((p: { id: string }) => p.id === viewed.you.participant).role, "participant");
  assert.equal((await action("end", grace, meeting.id)).status, 403);
  assert.equal((await action("end", starter, meeting.id)).status, 200);
  roster.delete("grace");
  assert.equal((await get(grace, group.id)).status, 404);
});
