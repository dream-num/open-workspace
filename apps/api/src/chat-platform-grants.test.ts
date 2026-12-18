import assert from "node:assert/strict";
import { test } from "node:test";
import { mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { DelegatedPlatformMention } from "@open-workspace/core/chat-platform-grants";
import { chatPlatformCapabilities as installs, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import type { AuthorizationDetail, GrantItem } from "@open-workspace/core/grant";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, almostNothing, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AGP-AT-03 and AGP-AT-09 bind two speakers' consent and replies to their signed deliveries`, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const invitations = new Map<string, string>();
    let supportsLinks = true, answersBuilt = 0;
    let bus!: Events, tasks!: Tasks;
    const fixture: ServerModule = {
      manifest: { id: "platformgrantfixture", version: "1.0.0", platform: 1, testing: true, requires: [CHAT_PLATFORMS, EVENTS, TASKS] },
      start(_context, services) {
        bus = services.get(EVENTS);
        tasks = services.get(TASKS);
        const platform = services.get(CHAT_PLATFORMS).get("test-chat")!;
        const connect = platform.connect;
        t.mock.method(platform, "connect", (bot?: string) => {
          const connector = connect(bot);
          return { ...connector, supports: { ...connector.supports, links: supportsLinks },
            answer(reply) { answersBuilt++; return connector.answer(reply); },
            private(target, speaker, text) {
              const token = /#\/platform-link\/([\w-]{43})$/.exec(text)?.[1];
              if (token) invitations.set(speaker.user, token);
              return connector.private(target, speaker, text);
            },
          } satisfies typeof connector;
        });
        return {};
      },
    };
    const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed", WORKSPACE_URL: "https://workspace.example.test",
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, fixture]);
    if (pg) t.after(() => pg.stop());
    const ada = await api.person("ada", "owner"), grace = await api.person("grace", "member");
    await api.organization("second", "Second");
    const other = await api.person("other", "owner", "second");
    const made = await api.capability(installs.create.id, { platform: "test-chat", installation: mention.team_id, appName: "Team bot" }, ada);
    assert.equal(made.status, 200);
    const local: string = made.body.installation.id;
    const enabled = await api.capability(installs.update.id, { id: local, credentials: { signingSecret: testSecret, botToken: "fixture-token" } }, ada);
    assert.equal(enabled.body.state, "active");
    const deliver = async (user: string, delivery: string) => {
      const raw = JSON.stringify({ ...mention, event_id: delivery, event: { ...mention.event, user } });
      const signature = signed(raw, String(Math.floor(Date.now() / 1000)));
      const response = await api.call("POST", new URL(made.body.requestUrl).pathname, raw, { ...signature.headers as Headers, "content-type": "application/json" });
      assert.equal(response.status, 200);
    };
    async function admit(delivery: string) {
      await bus.dispatch();
      let root: string | undefined;
      await t.waitFor(async () => {
        const records = await api.database.work.tasks.list({ workspace: "default", limit: 200 });
        root = records.find(row => row.kind === "identity.platform.agent.run" && (row.input as { deliveryId: string }).deliveryId === delivery)?.id;
        if (!root) await tasks.tick();
        assert.ok(root);
      }, { timeout: 5000 });
      return root!;
    }
    const handovers = async () => (await api.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 }))
      .map(event => { assert.equal(event.subject, local); return event.data as DelegatedPlatformMention; });
    const preview = (token: string, who: Headers) => api.call("POST", routes.platformLinkRequest, { token }, who);
    const confirm = (token: string, tag: string, selected: { index: number; duration: string }[], who: Headers) =>
      api.call("POST", routes.platformLinkConfirm, { token, selected }, { ...who, "if-match": tag });
    const reply = [{ index: 0, duration: "P7D" }];
    await deliver("A", "invite-a");
    await deliver("G", "invite-g");
    const a = invitations.get("A")!, g = invitations.get("G")!;
    assert.ok(a && g && a !== g);
    assert.deepEqual(await handovers(), []);
    assert.equal((await preview(a, other)).status, 410);
    const shown = await preview(a, ada);
    assert.equal(shown.status, 200);
    assert.deepEqual(shown.body.items.map((item: { detail: AuthorizationDetail }) => item.detail), [
      { type: "open_workspace_grant", actions: ["reply"], resource: { kind: "identity.app", id: local } }]);
    const tag = String(shown.headers.etag);
    assert.equal((await confirm(a, tag, [], ada)).status, 400);
    assert.equal((await confirm(a, tag, [{ index: 0, duration: "until_revoked" }], ada)).status, 403);
    assert.equal((await confirm(a, tag, [{ index: 3, duration: "P1D" }], ada)).status, 400);
    assert.equal((await api.capability("admin.setting.change", { key: "identity.grantDefault", value: "P1D", expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await confirm(a, tag, reply, ada)).status, 412);
    assert.equal((await confirm(a, String((await preview(a, ada)).headers.etag), [{ index: 0, duration: "P1D" }], ada)).status, 204);
    assert.equal((await confirm(g, String((await preview(g, grace)).headers.etag), reply, grace)).status, 204);
    await deliver("A", "a-task");
    await deliver("G", "g-task");
    const events = await handovers();
    assert.equal(events.length, 2);
    for (const [user, account, delivery] of [["A", "ada", "a-task"], ["G", "grace", "g-task"]]) {
      const event = events.find(e => e.deliveryId === delivery)!;
      const grant = await api.database.apps.grantOf("default", account, local);
      assert.ok(grant);
      assert.deepEqual(event, { deliveryId: delivery, installation: mention.team_id, speaker: { platform: "test-chat", user, workspace: mention.team_id },
        account, conversation: mention.event.channel, delegation: { client: local, name: "Team bot", grant: grant.id } });
    }
    assert.notEqual(events[0].delegation.grant, events[1].delegation.grant);
    const graceApp = await api.app("Team bot", grace, almostNothing, undefined, local);
    const adaApp = await api.app("Team bot", ada, almostNothing, undefined, local);
    async function invoke(channel: "HTTP" | "MCP", id: string, input: object, who: Headers) {
      if (channel === "HTTP") {
        const response = await api.capability(id, input, who);
        return response.status === 200 ? { value: response.body } : { error: response.body };
      }
      const { body } = await api.mcp("tools/call", { name: toolName(id), arguments: input }, who);
      assert.ok(body.result);
      return body.result.isError ? { error: body.result.structuredContent } : { value: JSON.parse(body.result.content[0].text) };
    }
    for (const who of [ada, grace]) assert.equal((await api.capability("copilot.policy.update",
      { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, who)).status, 200);
    const oldRoot = await admit("g-task");
    // The bot's reply goes to the thread where Grace mentioned it: it answers her own asking. A rule that forbids what
    // leaves the workspace still forbids it; one that asks first does not ask her back (section 13.1, answer 21).
    assert.equal((await api.capability("admin.setting.change", { key: "copilot.agentExternalActions", value: "forbidden", expectedVersion: 0 }, ada)).status, 200);
    const byPolicy = await invoke("HTTP", "identity.platform.mention.reply",
      { installationId: local, deliveryId: "g-task", text: "Fixture answer" }, graceApp.headers);
    assert.equal(byPolicy.error?.detail?.resolution, "forbidden_by_policy");
    assert.match(byPolicy.error.message, /copilot.agentExternalActions/);
    const configured = await api.capability("admin.setting.change", { key: "copilot.agentExternalActions", value: "ask", expectedVersion: 1 }, ada);
    assert.equal(configured.status, 200);
    // The two background runs may enqueue their own status notices during an HTTP or MCP call.
    // Only standalone sends can have been queued by the reply under test.
    const replies = async () => (await api.database.work.tasks.list({ workspace: "default", limit: 100 }))
      .filter(task => task.kind === "identity.platform.send" && !task.actor.rootTask).map(task => task.id).sort();
    await t.test("invalid destinations and unsupported links never build or queue a request", async () => {
      const answer = { installationId: local, deliveryId: "g-task", text: "Files" };
      const first = { text: "Workspace file", url: "https://workspace.example.test/d/1" };
      const before = await replies(), built = answersBuilt;
      for (const url of ["https://another.example.test/d/2", "https://workspace.example.test.other.test/d/2",
        "http://workspace.example.test/d/2", "https://workspace.example.test:8443/d/2", "blob:https://workspace.example.test/id"]) {
        const refused = await invoke("HTTP", "identity.platform.mention.reply", { ...answer, links: [first, { text: "Other", url }] }, graceApp.headers);
        assert.equal(refused.error?.code, "invalid_input");
      }
      supportsLinks = false;
      const refused = await invoke("MCP", "identity.platform.mention.reply", { ...answer, links: [first] }, graceApp.headers);
      supportsLinks = true;
      assert.equal(refused.error?.code, "unsupported");
      assert.equal(answersBuilt, built);
      assert.deepEqual(await replies(), before);
    });
    for (const channel of ["HTTP", "MCP"] as const) await t.test(channel + " enforces the speaker's selected items and delivery", async () => {
      assert.deepEqual((await invoke(channel, "identity.app.grant.list", { app: local }, other)).value, []);
      const links = [{ text: "Workspace file", url: "https://workspace.example.test/d/1" }];
      const answer = { installationId: local, deliveryId: "g-task", text: "Fixture answer", links };
      const cross = await invoke(channel, "identity.platform.mention.reply", answer, adaApp.headers);
      assert.equal(cross.error?.code, "forbidden", cross.error?.message);
      const own = await invoke(channel, "identity.platform.mention.reply", answer, graceApp.headers);
      assert.ok(own.value?.task, own.error?.message);
      assert.ok((await replies()).includes(own.value.task));
      const task = await api.database.work.tasks.get(own.value.task);
      assert.equal(task?.grantId, events.find(e => e.account === "grace")!.delegation.grant);
      const { request } = task?.input as { request: { body: string } };
      assert.deepEqual(JSON.parse(request.body), { conversation: mention.event.channel, thread: mention.event.ts, text: answer.text, links });
    });
    // Under "ask first", her replies went out and she was asked nothing about them.
    assert.deepEqual((await api.capability("workspace.request.list", { role: "decider" }, grace)).body, [], "Grace is asked nothing about her own reply");

    const items = async (who: Headers): Promise<GrantItem[]> => ((await invoke("MCP", "identity.app.grant.list", { app: local }, who)).value as GrantItem[])
      // Apart from the one item the fixture's app was connected with.
      .filter(item => item.resource.kind !== almostNothing.items[0].resource.kind);
    const adaItems = await items(ada), graceItems = await items(grace);
    assert.equal(graceItems.length, 1);
    assert.equal(adaItems.length, 1);
    assert.equal(adaItems[0].expiresAt! - adaItems[0].createdAt, 86_400_000);
    assert.equal(graceItems[0].expiresAt! - graceItems[0].createdAt, 7 * 86_400_000);
    const revoke = (id: string, who: Headers) => invoke("MCP", "identity.app.grant.revoke", { id }, who);
    assert.deepEqual((await revoke(graceItems[0].id, other)).value, { revoked: false });
    assert.deepEqual((await revoke(graceItems[0].id, grace)).value, { revoked: true });
    assert.equal((await api.capability("identity.platform.link.list", {}, grace)).body[0].revokedAt, undefined);
    await deliver("G", "ask-again");
    assert.equal((await api.database.chatPlatforms.delivery(local, "ask-again"))?.outcome, "not_linked");
    assert.ok(invitations.get("G") !== g && invitations.get("A") === a);
    const fresh = invitations.get("G")!;
    assert.equal((await confirm(fresh, String((await preview(fresh, ada)).headers.etag), reply, ada)).status, 409);
    await deliver("G", "renew");
    const renew = invitations.get("G")!;
    assert.equal((await confirm(renew, String((await preview(renew, grace)).headers.etag), reply, grace)).status, 204);
    await deliver("G", "renewed-task");
    assert.ok((await handovers()).some(event => event.deliveryId === "renewed-task"));
    const old = await api.database.platformGrants.deliveryItem(local, "g-task"), renewed = await api.database.platformGrants.deliveryItem(local, "renewed-task");
    assert.ok(old && renewed && old.id !== renewed.id && old.grant === renewed.grant);
    const activity = await bus.list({ workspace: "default", type: "identity.grant.item.created", limit: 100 });
    // Besides these two there is the one item the fixture's app was connected with.
    assert.deepEqual(activity.filter(event => event.actorid === "grace").map(event => event.data).filter(data => [old.id, renewed.id].includes((data as { item: string }).item)), [
      { grant: renewed.grant, item: renewed.id }, { grant: old.grant, item: old.id },
    ]);
    assert.equal(activity.filter(event => event.actorid === "grace").length, 3);
    for (const channel of ["HTTP", "MCP"] as const) {
      const history = await invoke(channel, "identity.app.grant.list", { app: local }, grace);
      assert.deepEqual((history.value as GrantItem[]).filter(item => item.resource.kind !== almostNothing.items[0].resource.kind).map(item => item.id).sort(), [old.id, renewed.id].sort());
    }
    // The old task has not ended; whether a tick has started it depends on the database's timing.
    assert.ok(["queued", "running"].includes((await tasks.get(oldRoot))?.state ?? ""));
    const answer = (channel: "HTTP" | "MCP", deliveryId: string) => invoke(channel, "identity.platform.mention.reply",
      { installationId: local, deliveryId, text: "Renewal answer" }, graceApp.headers);
    for (const channel of ["HTTP", "MCP"] as const) assert.equal((await answer(channel, "g-task")).error?.code, "forbidden");
    await admit("renewed-task");
    const sent: string[] = [];
    for (const channel of ["HTTP", "MCP"] as const) {
      const id = (await answer(channel, "renewed-task")).value?.task;
      assert.ok(id);
      sent.push(id);
    }
    await t.waitFor(async () => {
      await tasks.tick();
      for (const id of sent) assert.deepEqual((await tasks.get(id))?.output, { message: "123.45" });
    }, { timeout: 5000 });
    await deliver("G", "closing-task");
    const closingRoot = await admit("closing-task");
    const pending = (await answer("HTTP", "closing-task")).value?.task;
    assert.ok(pending);
    await tasks.cancel(closingRoot);
    for (const channel of ["HTTP", "MCP"] as const) assert.equal((await answer(channel, "closing-task")).error?.code, "forbidden");
    const base = adaItems.find(item => item.acts.includes("reply"))!;
    assert.equal((await invoke("HTTP", "identity.app.grant.narrow", { id: base.id, expiresAt: base.createdAt }, ada)).value.expiresAt, base.createdAt);
    await deliver("A", "expired-reply");
    assert.equal((await api.database.chatPlatforms.delivery(local, "expired-reply"))?.outcome, "not_linked");
    assert.deepEqual((await invoke("MCP", "identity.platform.link.remove", { speaker: shown.body.speaker }, ada)).value, { removed: true });
    assert.ok((await items(ada)).every(item => item.revokedAt !== undefined));
    assert.ok((await items(grace)).some(item => item.revokedAt === undefined));
    await deliver("A", "unlinked");
    assert.equal((await api.database.chatPlatforms.delivery(local, "unlinked"))?.outcome, "not_linked");
    const reusable = invitations.get("A")!;
    await deliver("A", "another-invitation");
    const once = invitations.get("A")!;
    assert.equal((await confirm(reusable, String((await preview(reusable, ada)).headers.etag), reply, ada)).status, 204);
    const overlapping = (await items(ada)).find(item => item.revokedAt === undefined)!;
    assert.equal((await confirm(once, String((await preview(once, ada)).headers.etag), [{ index: 0, duration: "once" }], ada)).status, 204);
    await deliver("A", "one-reply");
    const delegated = (await api.app("Team bot", ada, almostNothing, undefined, local)).headers;
    const onceReply = { installationId: local, deliveryId: "one-reply", text: "One reply" };
    assert.equal((await invoke("HTTP", "identity.platform.mention.reply", { ...onceReply, deliveryId: "g-task" }, delegated)).error?.code, "forbidden");
    assert.equal((await invoke("MCP", "identity.platform.mention.reply", { ...onceReply, deliveryId: "a-task" }, delegated)).error?.code, "forbidden");
    assert.equal((await invoke("HTTP", "identity.platform.mention.reply", onceReply, delegated)).error?.code, "forbidden");
    await admit("one-reply");
    // The root has consumed the single use. An independent HTTP operation cannot spend its receipt.
    assert.equal((await invoke("HTTP", "identity.platform.mention.reply", onceReply, delegated)).error?.code, "forbidden");
    assert.equal((await tasks.get(pending))?.error?.code, "forbidden");
    const consumed = await api.database.platformGrants.deliveryItem(local, "one-reply");
    assert.ok(consumed?.revokedAt && consumed.id !== overlapping.id);
    assert.equal((await items(ada)).find(item => item.id === overlapping.id)?.usedAt, undefined);
    assert.deepEqual((await revoke(overlapping.id, ada)).value, { revoked: true });
    await deliver("A", "after-once");
    assert.equal((await api.database.chatPlatforms.delivery(local, "after-once"))?.outcome, "not_linked");
    const graceSpeaker = events.find(event => event.account === "grace")!.speaker;
    assert.deepEqual((await invoke("HTTP", "identity.platform.link.remove", { speaker: graceSpeaker }, grace)).value, { removed: true });
    assert.ok((await items(grace)).every(item => item.revokedAt !== undefined));
    for (const delivery of ["g-task", "renewed-task"]) assert.equal(await api.database.platformGrants.deliveryItem(local, delivery), undefined);
    assert.deepEqual(await api.database.work.outbox.list({ workspace: "second", type: chatPlatformEvents.mention.type, limit: 100 }), []);
  });
}
