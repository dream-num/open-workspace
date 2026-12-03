import assert from "node:assert/strict";
import { test } from "node:test";
import { customerId, space, speaker, testCredentials } from "@open-workspace/connector-google-chat/testing";
import { createTimeService, fixedClock } from "@open-workspace/automation-server/flows";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as installs, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { chatTargetCapabilities as targets } from "@open-workspace/core/chat-platform-targets";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { googleSpaceStand, sourceScopes } from "./chat-google-space.testing.ts";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

interface Message { id: string; text: string; sender: { id: string; name: string; platform?: string }; notice?: unknown }

for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": a Google space reads only confirmed private events, follows edits and revocation, and starts the selected Flow once (BAT-10)", async t => {
    const clock = fixedClock(new Date().toISOString());
    t.mock.method(Date, "now", () => Date.parse(clock.now()));
    const advance = (ms: number) => clock.set(new Date(Date.parse(clock.now()) + ms).toISOString());
    const remote = googleSpaceStand();
    let bus!: Events, tasks!: Tasks;
    const probe: ServerModule = { manifest: { id: "googlespacefixture", version: "1", testing: true, platform: 1, requires: [TASKS, EVENTS], provides: [TIME] },
      start(_context, services) { tasks = services.get(TASKS); bus = services.get(EVENTS); services.provide(TIME, createTimeService({ clock })); return {}; } };
    const matrix = await homeserver(t), pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const ws = await accountsServer(t, { WORKSPACE_URL: "https://workspace.test", WORKSPACE_TESTING: "1",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,automation,googlechat,googlespacefixture",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, probe], { outsideTransport: remote.transport, taskClock: () => Date.parse(clock.now()) }).finally(() => { if (pg) t.after(pg.stop); });
    const life = 40 * 86_400_000;
    let owner = await ws.person("space-manager", "owner", "default", life), reader = await ws.person("space-member", "member", "default", life);
    const outside = await ws.person("elsewhere", "member", "default", life);
    const call = async (id: string, args: object, who = owner) => {
      const res = await ws.capability(id, args, who);
      assert.equal(res.status, 200, id + " " + JSON.stringify(res.body)); return res.body;
    };
    const flush = async () => { for (let i = 0; i < 9; i++) { await bus.dispatch(); await tasks.tick(); await tasks.idle(); } };
    const id = (await call(installs.create.id, { platform: "googlechat", appName: "Design room" })).installation.id;
    const active = await call(installs.update.id, { id, credentials: testCredentials, state: "on" });
    assert.equal(active.state, "active");
    const target = await call(targets.create.id, { platform: "googlechat", connection: "app", installation: id, link: "https://chat.google.com/room/" + space.slice(7) });
    assert.deepEqual(target.sourceScopes, sourceScopes);
    const ready = () => call(targets.sourceCheck.id, { id: target.id });
    assert.deepEqual(await ready(), { ready: false, why: "connection_off" });
    const room = await call("chat.conversation.create", { kind: "space", name: "Engineering decisions", people: ["space-member"] });
    const pair = { conversation: room.id, recipient: { kind: "target", id: target.id }, receivePrivateText: true, operation: "pair-design-room" };
    assert.equal((await ws.capability("chat.forwardrule.create", pair, owner)).status, 403);
    const opt = await call(installs.update.id, { id, privateChannelMessages: true });
    assert.deepEqual(opt.manifest.googleCloud.privateSpaceSource.requiredAdminApprovedScopes, sourceScopes);
    remote.approve(false); assert.deepEqual(await ready(), { ready: false, why: "missing_permission" }); remote.approve(true);
    remote.setCustomer("C0another"); assert.deepEqual(await ready(), { ready: false, why: "not_allowed" }); remote.setCustomer(customerId);
    remote.setVisibility("DISCOVERABLE"); assert.deepEqual(await ready(), { ready: false, why: "not_allowed" }); remote.setVisibility("PRIVATE");
    remote.setExternal(true); assert.equal((await ws.capability("chat.forwardrule.create", pair, owner)).status, 403); remote.setExternal(false);
    assert.deepEqual(await ready(), { ready: true });
    remote.approve(false); assert.deepEqual(await ready(), { ready: false, why: "missing_permission" }); remote.approve(true);
    assert.equal((await ws.capability(targets.sourceCheck.id, { id: target.id }, reader)).status, 403);
    remote.add("before-pair", "Private prehistory", Date.now() - 100);
    assert.equal((await ws.capability("chat.forwardrule.create", pair, reader)).status, 403);
    const pairing = await call("chat.forwardrule.create", pair), rule = pairing.rule;
    const selected = await ws.mcp("tools/call", { name: toolName("chat.forwardrule.list"), arguments: { conversation: room.id, incomingOnly: true, rule: rule.id } }, reader);
    assert.deepEqual(JSON.parse(selected.body.result.content[0].text).rules.map((r: { rule: { id: string } }) => r.rule.id), [rule.id]);
    const self = (await call("chat.conversation.self", {}, reader)).id;
    const flow = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "google-decisions", version: "1.0.0", metadata: { chatMessage: { contains: "Forecast" } } },
      schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id, sender: "rule:" + rule.id } } } } },
      do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: self, text: "Forecast needs your review" } } }],
    } }, reader);
    await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, reader);
    const messages = async (conversation: string, thread?: string) =>
      ((await call("chat.message.list", { conversation, ...(thread && { thread }) }, reader)).messages as Message[]).filter(m => !m.notice);
    advance(10_000);
    const first = Date.now() - 2000, root = remote.add("root", "Old <users/200> references", first);
    // The event is genuine but its text is stale by the time the worker asks Google for the original.
    remote.current.get(root)!.text = "Forecast proposal for <" + speaker + "> and <users/200>";
    remote.add("hidden", "Private response", first, { privateMessageViewer: { name: speaker } });
    remote.add("robot", "Bot echo", first, { sender: { type: "BOT", name: "users/app" } });
    remote.add("foreign", "Foreign sender", first, { sender: { type: "HUMAN", name: speaker, domainId: "other" } });
    remote.add("child", "Reply in the Google thread", first + 1, { threadReply: true });
    await flush();
    const originals = await messages(room.id);
    assert.deepEqual(originals.map(m => m.text), ["Forecast proposal for @Grace Lin and @…"]);
    const original = originals[0]!;
    assert.deepEqual(original.sender, { kind: "app", id: "rule:" + rule.id, name: "Grace Lin (Google Chat)", platform: "googlechat" });
    assert.deepEqual((await messages(room.id, original.id)).map(m => m.text), ["Reply in the Google thread"]);
    assert.deepEqual((await messages(self)).map(m => m.text), ["Forecast needs your review"]);
    assert.equal((await ws.capability("chat.message.get", { conversation: room.id, message: original.id }, outside)).status, 404);
    assert.ok(remote.pages.some(page => page.page && remote.pages.some(firstPage => !firstPage.page && firstPage.filter === page.filter)));
    assert.ok(remote.reads.includes(root)); assert.equal(remote.writes.length, 0);
    const handoffs = await ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.privateMessage.type, limit: 100 });
    assert.ok(handoffs.length); assert.ok(!JSON.stringify(handoffs).includes("Forecast"));
    const late = remote.add("late", "Arrived late at the original timestamp", first);
    advance(61_000); await flush();
    assert.equal((await messages(room.id)).filter(m => m.text === "Arrived late at the original timestamp").length, 1);
    assert.ok(remote.reads.includes(late)); assert.equal((await messages(self)).length, 1);
    remote.add("root", "Forecast revised by its author", Date.now(), {}, "updated");
    advance(61_000); await flush();
    assert.equal((await messages(room.id)).find(m => m.id === original.id)?.text, "Forecast revised by its author");
    remote.interruptRoot(); remote.add("recover-child", "Reply after a temporary lookup failure", Date.now(), { threadReply: true });
    advance(61_000); await flush();
    assert.ok(!(await messages(room.id, original.id)).some(m => m.text.includes("temporary")));
    advance(301_000); await flush();
    assert.equal((await messages(room.id, original.id)).filter(m => m.text.includes("temporary")).length, 1);
    remote.loseReply();
    const outgoing = await call("chat.message.send", { conversation: room.id, thread: original.id, text: "<users/all> Reply with the reviewed text" }, reader);
    await flush(); advance(15_000); await flush();
    assert.equal(remote.writes.length, 1); assert.equal(remote.copies.size, 1); assert.doesNotMatch(String(remote.writes[0]!.body.text), /<users\/all>/);
    await call("chat.message.edit", { conversation: room.id, message: outgoing.id, text: "Edited native reply" }, reader);
    await flush(); assert.equal(remote.writes.at(-1)?.method, "PATCH");
    await call("chat.message.remove", { conversation: room.id, message: outgoing.id }, reader);
    await flush(); assert.equal(remote.writes.at(-1)?.method, "DELETE");
    remote.add("root", "", Date.now(), {}, "deleted");
    advance(61_000); await flush();
    const removed = (await messages(room.id)).find(m => m.id === original.id);
    assert.ok(!removed || !removed.text, JSON.stringify(removed));
    remote.member(false); remote.add("removeduser", "Former member", Date.now());
    advance(61_000); await flush();
    assert.ok(!(await messages(room.id)).some(m => m.text === "Former member"));
    remote.member(true); remote.setExternal(true); remote.add("opened", "Public space", Date.now());
    advance(61_000); await flush();
    assert.ok(!(await messages(room.id)).some(m => m.text === "Public space"));
    const paused = await call("chat.forwardrule.pause", { rule: rule.id, expectedVersion: pairing.version }); remote.setExternal(false);
    advance(2000); remote.add("while-paused", "While the rule was paused", Date.now()); advance(61_000); await flush();
    await call("chat.forwardrule.resume", { rule: rule.id, expectedVersion: paused.version });
    advance(2000); remote.add("resumed", "Accepted after resuming", Date.now()); advance(61_000); await flush();
    assert.equal((await messages(room.id)).filter(m => m.text === "Accepted after resuming").length, 1);
    assert.ok(!(await messages(room.id)).some(m => ["While the rule was paused", "Public space"].includes(m.text)));
    const day = 86_400_000;
    advance(31 * day);
    // A person returning after a month signs in again. Worker recovery does not depend on that session.
    owner = await ws.person("space-manager", "owner", "default", life);
    reader = await ws.person("space-member", "member", "default", life);
    remote.add("during-outage", "Recovered within provider retention", Date.now() - day);
    await flush(); advance(61_000); await flush();
    assert.equal((await messages(room.id)).filter(m => m.text === "Recovered within provider retention").length, 1);
    await call(installs.update.id, { id, privateChannelMessages: false });
    const calls = remote.pages.length;
    remote.add("after", "After revocation", Date.now()); advance(3600_000); await flush();
    assert.equal(remote.pages.length, calls);
    assert.equal((await messages(self)).length, 1);
  });
}
