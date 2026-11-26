import { rtcModule } from "@open-workspace/rtc-server";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultCallPolicy, JOIN_GRANT_AUDIENCE, type MediaObjectBinding } from "@open-workspace/core/call";
import { DEFAULT_WORKSPACE, type ExecutionContext } from "@open-workspace/core/context";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { RTC_PERMISSIONS, type CallAuthority, type CallMembership, type RtcPermissions } from "@open-workspace/server-core/call-permissions";
import { readConfig, type Config } from "@open-workspace/server-core/config";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { compose, installed, type WorkspaceServer } from "./server.ts";

const workspace = DEFAULT_WORKSPACE;
const call = "planning";
const subject = (id: string, tenant: string = workspace): ExecutionContext => ({
  workspace: tenant, actor: { kind: "person", id, name: id }, scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
});

async function instance(config: Config, authority: CallAuthority) {
  let permissions!: RtcPermissions;
  // Provide controlled media ownership; grant signing and one-use receipts use the real host.
  const owner: ServerModule = {
    manifest: { id: "rtcfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [RTC_PERMISSIONS] },
    start(_context, services) {
      permissions = services.get(RTC_PERMISSIONS);
      return {};
    },
  };
  const server = await compose(config, [...installed.map(m => m.manifest.id === "rtc" ? rtcModule(authority) : m), owner]);
  return { server, permissions };
}

for (const database of ["sqlite", "postgres"] as const) test(`${database}: scoped join grants and ownership checks without a media engine (RAT-10)`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "rtc-grants-"));
  const servers: WorkspaceServer[] = [];
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  try {
    const config = readConfig({
      WORKSPACE_DATA: directory, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off", WORKSPACE_MODULES: "rtc,rtcfixture",
      WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"),
      ...(pg ? { WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
    const ada = subject("ada");
    const bob = subject("bob");
    const member: CallMembership = {
      workspace, call, user: "ada", participant: "p-ada", role: "participant", admission: "admitted",
      policy: { ...defaultCallPolicy, publish: { audio: "everyone", video: "everyone", screen: "hosts" } }, policyRevision: 3, mediaEpoch: 2,
    };
    const track: MediaObjectBinding = { workspace, call, endpoint: "bob-device", epoch: 2, kind: "producer", active: true };
    let publisherActive = true;
    const authority: CallAuthority = {
      async membership(tenant, room, user) {
        if (tenant !== workspace || room !== call) return;
        if (user === ada.actor.id) return member;
        if (user === bob.actor.id) return { ...member, user, participant: "p-bob" };
      },
      async endpoint(tenant, room, id) {
        if (tenant !== workspace || room !== call) return;
        if (id === "ada-device") return { participant: "p-ada", active: true };
        if (id === "bob-device") return { participant: "p-bob", active: publisherActive };
      },
      async mediaObject(tenant, room, id) {
        if (tenant === workspace && room === call && id === "track") return track;
      },
    };
    const origin = await instance(config, authority);
    servers.push(origin.server);
    const replica = await instance(config, authority);
    servers.push(replica.server);
    const rtc = origin.permissions;
    const endpoint = "ada-device";
    const issue = () => rtc.issue(ada, call, endpoint);
    const consume = (grant: string) => replica.permissions.consume(ada, call, endpoint, grant);
    assert.equal((await rtc.check(ada, call, "media.publishAudio")).participant, "p-ada");
    await assert.rejects(rtc.check(ada, call, "media.publishScreen"), { code: "forbidden" });
    await assert.rejects(rtc.check(subject("outsider"), call, "call.join"), { code: "not_found" });
    await assert.rejects(rtc.issue(ada, call, "bob-device"), { code: "not_found" });
    const observer = { ...ada, scopes: ["read"] as ("read" | "write")[] };
    const listening = await rtc.issue(observer, call, endpoint);
    assert.deepEqual((await replica.permissions.consume(observer, call, endpoint, listening)).actions, ["call.join", "media.subscribe"]);
    const grant = await issue();
    await assert.rejects(replica.permissions.consume(observer, call, endpoint, grant), { code: "forbidden" });
    for (const [who, room, device] of [
      [bob, call, "bob-device"], [subject("ada", "south"), call, endpoint], [ada, "other-call", endpoint], [ada, call, "bob-device"],
    ] as const) {
      await assert.rejects(replica.permissions.consume(who, room, device, grant), { code: "forbidden" });
    }
    // Another installation can issue a normal grant for the same subject and endpoint. Its signature is not trusted here.
    const separate = await instance({ ...config, variables: { ...config.variables, WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex") } }, authority);
    servers.push(separate.server);
    await assert.rejects(consume(await separate.permissions.issue(ada, call, endpoint)), { code: "unauthenticated" });
    await assert.rejects(consume("invalid-credential"), { code: "unauthenticated" });
    const claims = await consume(grant);
    assert.deepEqual([claims.aud, claims.org, claims.call, claims.sub, claims.participant, claims.endpoint, claims.policy, claims.epoch],
      [JOIN_GRANT_AUDIENCE, workspace, call, "ada", "p-ada", endpoint, 3, 2]);
    assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 60);
    assert.ok(!claims.actions.includes("media.publishScreen"));
    await assert.rejects(rtc.consume(ada, call, endpoint, grant), { code: "forbidden" });

    const once = await issue();
    const claimsAcrossInstances = await Promise.allSettled([rtc.consume(ada, call, endpoint, once), consume(once)]);
    assert.equal(claimsAcrossInstances.filter(result => result.status === "fulfilled").length, 1);
    const refused = claimsAcrossInstances.find(result => result.status === "rejected");
    assert.equal(refused?.reason.code, "forbidden");

    const beforePolicyChange = await issue();
    member.policyRevision++;
    await assert.rejects(consume(beforePolicyChange), { code: "forbidden" });
    const beforeRestart = await issue();
    member.mediaEpoch++;
    await assert.rejects(consume(beforeRestart), { code: "forbidden" });

    const media = (action: "subscribe" | "close") => rtc.media(ada, call, endpoint, "track", action);
    await assert.rejects(media("subscribe"), { code: "not_found" });
    track.epoch = member.mediaEpoch;
    await media("subscribe");
    await assert.rejects(media("close"), { code: "forbidden" });
    await rtc.media(bob, call, "bob-device", "track", "close");
    publisherActive = false;
    await assert.rejects(media("subscribe"), { code: "forbidden" });
    publisherActive = true;
    track.kind = "consumer";
    await assert.rejects(media("subscribe"), { code: "forbidden" });
    track.kind = "producer";
    track.active = false;
    await assert.rejects(media("subscribe"), { code: "forbidden" });
    track.active = true;
    track.call = "other-call";
    await assert.rejects(media("subscribe"), { code: "not_found" });
    track.call = call;
    track.workspace = "south";
    await assert.rejects(media("subscribe"), { code: "not_found" });
    track.workspace = workspace;
    member.admission = "removed";
    await assert.rejects(issue(), { code: "not_found" });
    await assert.rejects(media("subscribe"), { code: "not_found" });
  } finally {
    try { for (const server of servers.reverse()) await server.close(); }
    finally {
      try { await pg?.stop(); } finally { removeTestDirectory(directory); }
    }
  }
});
