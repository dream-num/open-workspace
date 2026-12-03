import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as installs } from "@open-workspace/core/chat-platform-installations";
import { chatTargetCapabilities as targets } from "@open-workspace/core/chat-platform-targets";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { rsc, rscLink } from "./testing-teams-channel.ts";
import { teamsWriteFixture } from "./testing-teams-writes.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": paired Teams Bot roots, replies and revisions use a verified private channel and one Graph receipt (BAT-10)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(pg.stop);
  const matrix = await homeserver(t), fixture = teamsWriteFixture();
  // The Matrix child uses the real clock. Keep its new events after each accelerated retry and resume.
  let clock = Date.now() - 120_000, tasks!: Tasks, events!: Events;
  t.mock.method(Date, "now", () => clock);
  const observer: ServerModule = { manifest: { id: "teamswrites", version: "1.0.0", platform: PLATFORM_API, requires: [TASKS, EVENTS] },
    start(_context, services) { events = services.get(EVENTS); tasks = services.get(TASKS); return {}; } };
  const server = await accountsServer(t, { WORKSPACE_URL: "https://workspace.example.test", WORKSPACE_WORKER: "off",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,automation,chat,teams,teamswrites",
    WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY, ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) },
  [...installed, observer], { outsideTransport: fixture.transport, taskClock: () => clock });
  const owner = await server.person("route-owner", "owner", "default", 3_600_000);
  const manager = await server.person("space-manager", "member", "default", 3_600_000), member = await server.person("room-writer", "member", "default", 3_600_000);
  const ok = async (id: string, args: object, who = owner) => {
    const result = await server.capability(id, args, who);
    assert.equal(result.status, 200, id + " " + JSON.stringify(result.body)); return result.body;
  };
  async function flush() { for (let i = 0; i < 9; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } }
  const { installation } = await ok(installs.create.id, { platform: "teams", appName: "Company bot" });
  await ok(installs.update.id, { id: installation.id, credentials: { appId: rsc.app, appSecret: rsc.secret, tenantId: rsc.tenant }, privateChannelMessages: true, state: "on" });
  const target = await ok(targets.create.id, { installation: installation.id, platform: "teams", connection: "app", link: rscLink });
  assert.equal(target.can.post, false); assert.equal(target.writeStatus.state, "off");
  const room = await ok("chat.conversation.create", { kind: "space", name: "Roadmap review", people: ["room-writer"] }, manager);
  const pair = { conversation: room.id, recipient: { kind: "target", id: target.id }, receivePrivateText: true };
  const old = await ok("chat.forwardrule.create", { ...pair, operation: "original-read-rule" }, manager);
  assert.equal(old.rule.direction, "incoming");
  assert.equal((await server.capability(targets.pairedWrite.id, { id: target.id, action: "begin" }, manager)).status, 403);
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
  const begin = await server.mcp("tools/call", { name: toolName(targets.pairedWrite.id), arguments: { id: target.id, action: "begin" } }, owner);
  const command = JSON.parse(begin.body.result.content[0].text).challenge as string;
  assert.ok(command.startsWith("OWS pair "));
  const callback = async (options?: Parameters<typeof fixture.challenge>[2]) => {
    const d = fixture.challenge(command, clock, options);
    return server.call("POST", "/workspace-api/chat-platforms/teams/" + rsc.app + "/events", d.rawBody, { "content-type": "application/json", ...d.headers as Headers });
  };
  assert.equal((await callback({ service: "https://smba.trafficmanager.net/emea/" })).status, 401);
  assert.equal((await callback({ team: rsc.speaker })).status, 200);
  assert.equal((await callback({ channel: "19:other@thread.tacv2" })).status, 200);
  assert.equal((await ok(targets.get.id, { id: target.id })).writeStatus.state, "waiting");
  assert.equal((await callback({ bodyOnly: true })).status, 200);
  const verify = () => server.capability(targets.pairedWrite.id, { id: target.id, action: "check" }, owner);
  assert.equal((await verify()).status, 403); assert.equal(fixture.writes.length, 0);
  assert.equal((await callback()).status, 200);
  fixture.state.guest = true; assert.equal((await verify()).status, 403); fixture.state.guest = false;
  fixture.hooks.original = async () => {
    await server.database.organization.putMember("default", "route-owner", "member", "active", "test", clock);
  };
  assert.equal((await verify()).status, 403);
  assert.equal(fixture.writes.length, 0);
  delete fixture.hooks.original;
  await server.database.organization.putMember("default", "route-owner", "owner", "active", "test", clock);
  assert.equal((await ok(targets.get.id, { id: target.id })).writeStatus.state, "received");
  fixture.modes.hideReceipts = true; fixture.modes.loseNext = true;
  const checked = await Promise.all([verify(), verify()]);
  assert.deepEqual(checked.map(a => [a.status, a.body.state]), [[200, "checking"], [200, "checking"]]);
  assert.equal(fixture.writes.length, 1); assert.equal((await verify()).body.state, "checking");
  fixture.modes.hideReceipts = false; fixture.modes.beforeReceiptPages = 12;
  fixture.modes.receiptPages = [];
  assert.equal((await verify()).body.state, "checking");
  fixture.hooks.receipt = async page => {
    if (page === 12) await server.database.organization.putMember("default", "route-owner", "member", "active", "test", clock);
  };
  assert.equal((await verify()).status, 403);
  delete fixture.hooks.receipt;
  await server.database.organization.putMember("default", "route-owner", "owner", "active", "test", clock);
  assert.equal((await ok(targets.get.id, { id: target.id })).writeStatus.state, "checking");
  assert.deepEqual(fixture.modes.receiptPages, Array.from({ length: 13 }, (_, n) => n));
  assert.equal((await verify()).body.state, "ready");
  assert.deepEqual(fixture.modes.receiptPages.slice(-3), [10, 11, 12]);
  assert.equal(fixture.writes.length, 1); fixture.modes.beforeReceiptPages = 0;
  assert.equal((await ok(targets.get.id, { id: target.id })).can.post, true);
  const send = (text: string, thread?: string) => ok("chat.message.send", { conversation: room.id, text, ...(thread && { thread }) }, member);
  await send("Keep the existing rule read-only"); await flush(); assert.equal(fixture.writes.length, 1);
  await ok("chat.forwardrule.remove", { rule: old.rule.id, expectedVersion: old.version }, manager);
  assert.equal((await server.capability("chat.forwardrule.create", { ...pair, sendPairedText: true, operation: "member-escalation" }, member)).status, 403);
  const rule = await ok("chat.forwardrule.create", { ...pair, sendPairedText: true, operation: "manager-write-consent" }, manager);
  assert.equal(rule.rule.direction, "two-way"); assert.deepEqual(rule.rule.fields, ["text"]);
  fixture.modes.loseNext = true; fixture.modes.hideReceipts = true;
  const root = await send("Final design <at>everyone</at>"); await flush();
  const confirmedCount = () => fixture.writes.filter(write => write.method === "POST").length;
  assert.equal(confirmedCount(), 2);
  const remoteRoot = fixture.writes.at(-1)!.id;
  const reply = await send("A native response", root.id); await flush(); assert.equal(confirmedCount(), 2, "a missing root receipt keeps the reply behind it");
  fixture.modes.hideReceipts = false; fixture.modes.beforeReceiptPages = 12;
  clock += 2000; await flush(); assert.equal(confirmedCount(), 2);
  clock += 2000; await flush(); fixture.modes.beforeReceiptPages = 0;
  clock += 2000; await flush(); clock += 2000; await flush();
  assert.equal(confirmedCount(), 3); const remoteReply = fixture.writes.at(-1)!;
  assert.equal(remoteReply.parent, remoteRoot); assert.ok(remoteReply.text?.startsWith("A native response"));
  await ok("chat.message.edit", { conversation: room.id, message: reply.id, text: "Updated response" }, member); await flush();
  assert.ok(fixture.writes.some(x => x.method === "PUT" && x.id === remoteReply.id && x.text === "Updated response"));
  await ok("chat.message.remove", { conversation: room.id, message: reply.id }, member); await flush();
  assert.ok(fixture.writes.some(x => x.method === "DELETE" && x.id === remoteReply.id));
  fixture.modes.wrongAuthor = true;
  await ok("chat.message.edit", { conversation: room.id, message: root.id, text: "Must not replace an unrelated app's text" }, member); await flush();
  assert.ok(!fixture.writes.some(x => x.method === "PUT" && x.id === remoteRoot)); fixture.modes.wrongAuthor = false;
  const bytes = Buffer.from("a private attachment"), beforeAttachment = confirmedCount();
  const upload = await server.call("POST", "/workspace-api/uploads", { name: "Internal-Figures.txt", mediaType: "text/plain", size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") }, member);
  assert.equal(upload.status, 201);
  const written = await server.server.app.inject({ method: "PATCH", url: upload.body.url, payload: bytes, headers: { ...member,
    host: "workspace.example.test", "content-type": "application/offset+octet-stream", "upload-offset": "0" } });
  assert.equal(written.statusCode, 200);
  const files = [upload.body.fileId];
  await ok("chat.message.send", { conversation: room.id, text: "", files }, member); await flush();
  assert.equal(confirmedCount(), beforeAttachment);
  await ok("chat.message.send", { conversation: room.id, text: "Only this sentence is paired", files }, member); await flush();
  assert.equal(confirmedCount(), beforeAttachment + 1);
  assert.match(fixture.writes.at(-1)!.text!, /^Only this sentence is paired\n\n\[OWS receipt [\da-f-]+\]$/);
  const count = confirmedCount();
  fixture.modes.throttleNext = true;
  await send("Retry once after a definite rate limit"); await flush();
  assert.equal(confirmedCount(), count);
  clock += 2100; await flush(); assert.equal(confirmedCount(), count + 1);
  fixture.modes.hideReceipts = true; fixture.modes.loseNext = true;
  await send("A delivery that stays unconfirmed"); await flush();
  for (let retry = 0; retry < 12; retry++) { clock += 2100; await flush(); }
  assert.equal(confirmedCount(), count + 2);
  const list = () => ok("chat.forwardrule.list", { conversation: room.id, rule: rule.rule.id }, manager);
  const stopped = (await list()).rules[0];
  assert.equal(stopped.rule.state, "stopped"); assert.equal(stopped.rule.stopped.why, "other");
  fixture.modes.hideReceipts = false;
  await ok("chat.forwardrule.resume", { rule: rule.rule.id, expectedVersion: stopped.version }, manager);
  await flush(); assert.equal(confirmedCount(), count + 2);
  await send("Forward new decisions after the manager resumes"); await flush();
  assert.equal(confirmedCount(), count + 3);
  const before = fixture.writes.length;
  // Off/on in the same millisecond and a backwards wall clock cannot reactivate the old grant.
  const read = (enabled: boolean) => ok(installs.update.id, { id: installation.id, privateChannelMessages: enabled });
  await read(false);
  const stale = fixture.challenge(command, clock), activity = JSON.parse(stale.rawBody);
  const ignored = await server.call("POST", "/workspace-api/chat-platforms/teams/" + rsc.app + "/events", stale.rawBody,
    { "content-type": "application/json", ...stale.headers as Headers });
  assert.equal(ignored.status, 200);
  assert.equal(await server.database.chatPlatforms.delivery(installation.id, activity.conversation.id + "\n" + activity.id), undefined);
  await read(true);
  assert.equal((await ok(targets.get.id, { id: target.id })).writeStatus.state, "off");
  const replacement = await ok(targets.pairedWrite.id, { id: target.id, action: "begin" });
  assert.notEqual(replacement.challenge, command);
  const priorConsent = (await server.database.chatPlatforms.installation("default", installation.id))!.privateChannelSince!;
  clock -= 15;
  await ok(installs.update.id, { id: installation.id, credentials: { appSecret: rsc.secret } });
  const currentConsent = (await server.database.chatPlatforms.installation("default", installation.id))!.privateChannelSince!;
  assert.ok(currentConsent > priorConsent);
  assert.equal((await ok(targets.get.id, { id: target.id })).writeStatus.state, "off");
  await ok(targets.pairedWrite.id, { id: target.id, action: "disable" });
  await send("The withdrawn channel must receive nothing"); clock += 60_000; await flush();
  assert.equal(fixture.writes.length, before);
  const withdrawn = (await list()).rules[0];
  assert.equal((await server.capability("chat.forwardrule.resume", { rule: rule.rule.id, expectedVersion: withdrawn.version }, manager)).status, 412);
  assert.equal((await ok(targets.get.id, { id: target.id })).can.post, false);
});
