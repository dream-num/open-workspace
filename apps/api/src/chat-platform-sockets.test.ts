import assert from "node:assert/strict";
import { test } from "node:test";
import { appId, appSecret, botUserId, decodeFrame, encodeFrame, mention as feishu, tenantToken } from "@open-workspace/connector-feishu/testing";
import { mention as slack } from "@open-workspace/connector-slack/testing";
import { chatPlatformCapabilities as ops } from "@open-workspace/core/chat-platform-installations";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_RUNS } from "@open-workspace/server-core/agent-runs";
import { KEPT_CONNECTIONS, type KeptConnections, type OutsideSocketEvents } from "@open-workspace/server-core/kept-connections";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { withoutProviders } from "./task-stand-in.testing.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a worker receives Slack and Feishu on internal installations, with no public callbacks`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let keeper!: KeptConnections;
  const runs: string[] = [];
  const observer: ServerModule = {
    manifest: { id: "socketfixture", version: "0.1.0", platform: PLATFORM_API, requires: [KEPT_CONNECTIONS], provides: [AGENT_RUNS] },
    start(_context, services) {
      keeper = services.get(KEPT_CONNECTIONS);
      services.provide(AGENT_RUNS, {
        async start(request, as, report) {
          assert.equal(as.actor.id, "person");
          runs.push(request.prompt);
          if (request.prompt.includes("personal")) return report({ state: "completed", answer: "Personal result" });
          return report({ state: "completed", answer: "Public reply", read: [] });
        },
      });
      return {};
    },
  };
  const sockets = new Map<string, OutsideSocketEvents>();
  const closed: string[] = [], replies: { user?: string; channel?: string; receive_id?: string; text?: string; content?: string; blocks?: unknown[]; thread_ts?: string }[] = [];
  const acknowledgments: string[] = [];
  const ok = (body: object) => ({ status: 200, body: JSON.stringify(body) });
  const ws = await accountsServer(t, {
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_URL: "https://workspace.internal.test", WORKSPACE_MODULES: "organization,authorization,files,drive,slack,feishu,socketfixture",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...withoutProviders(AGENT_RUNS)(installed), observer], {
    outsideSocket(url, on) {
      const name = url.includes("slack.com") ? "slack" : "feishu";
      sockets.set(name, on);
      queueMicrotask(() => {
        on.open();
        if (name === "slack") on.message(JSON.stringify({ type: "hello", connection_info: { app_id: "A1" } }));
      });
      return {
        send(text) { acknowledgments.push(JSON.parse(text).envelope_id); },
        sendBinary(bytes) {
          const frame = decodeFrame(bytes);
          if (frame.method === 0) {
            assert.equal(frame.service, 42);
            on.binary!(encodeFrame({ ...frame, headers: [["type", "pong"]] }));
          } else {
            assert.equal(JSON.parse(Buffer.from(frame.payload!).toString()).code, 200);
            acknowledgments.push(frame.log);
          }
        },
        close() { closed.push(name); },
      };
    },
    async outsideTransport(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/apps.connections.open") {
        assert.equal(request.headers.authorization, "Bearer fixture-app");
        return ok({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=test" });
      }
      if (path === "/callback/ws/endpoint") {
        assert.deepEqual(JSON.parse(request.body), { AppID: appId, AppSecret: appSecret });
        assert.equal(request.headers.authorization, undefined);
        return ok({ code: 0, data: { URL: "wss://msg-frontier.feishu.cn/ws?service_id=42", ClientConfig: { PingInterval: 60 } } });
      }
      if (path === "/open-apis/auth/v3/tenant_access_token/internal") return ok({ code: 0, tenant_access_token: tenantToken, expire: 7200 });
      if (path === "/open-apis/bot/v3/info") return ok({ code: 0, bot: { activate_status: 2, open_id: botUserId } });
      if (path === "/api/auth.test") return ok({ ok: true, user_id: "U1", bot_id: "B1",
        team_id: request.headers.authorization === "Bearer wrong-team" ? "T2" : slack.team_id });
      replies.push(JSON.parse(request.body));
      if (path.startsWith("/api/")) {
        assert.equal(request.headers.authorization, "Bearer fixture-bot");
        return ok({ ok: true, ts: "123.45" });
      }
      assert.equal(request.headers.authorization, "Bearer " + tenantToken);
      return ok({ code: 0, data: { message_id: "om_reply" } });
    },
  }).catch(async error => { await pg?.stop(); throw error; });
  if (pg) t.after(() => pg.stop());
  const admin = await ws.person("admin", "owner"), member = await ws.person("person", "member");
  const call = async (id: string, input: object) => {
    const response = await ws.capability(id, input, admin);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.doesNotMatch(JSON.stringify(response.body), /fixture-app|fixture-bot|test-app-secret|ticket=test/);
    return response.body;
  };
  const create = async (platform: string, installation?: string) => (await call(ops.create.id, { platform, installation, socketMode: true })).installation;
  const first = await create("slack", slack.team_id), second = await create("feishu");
  assert.equal(first.manifest.settings.socket_mode_enabled, true);
  assert.equal(first.requestUrl, undefined);
  assert.deepEqual(second.credentials.map((field: { id: string }) => field.id), ["appId", "appSecret"]);
  assert.equal(second.manifest.events.delivery, "websocket");
  assert.notEqual((await ws.capability(ops.update.id, { id: first.id, socketMode: false }, member)).status, 200);
  const wrong = await ws.capability(ops.update.id, { id: first.id, credentials: { appToken: "fixture-app", botToken: "wrong-team" } }, admin);
  assert.equal(wrong.status, 400);
  await call(ops.update.id, { id: first.id, credentials: { appToken: "fixture-app", botToken: "fixture-bot" } });
  await call(ops.update.id, { id: second.id, credentials: { appId, appSecret } });
  await keeper.round();
  await t.waitFor(async () => {
    const list = await call(ops.list.id, {});
    assert.equal(list.filter((row: { connection: { state: string } }) => row.connection.state === "connected").length, 2);
  });
  for (const [name, installation, body] of [["slack", slack.team_id, slack], ["feishu", appId, feishu]] as const) {
    const reply = await ws.call("POST", "/workspace-api/chat-platforms/" + name + "/" + installation + "/events", body);
    assert.equal(reply.status, 404);
  }
  const envelope = JSON.stringify({ type: "events_api", envelope_id: "E1", payload: { ...slack, api_app_id: "A1", authorizations: [{ is_bot: true, user_id: "U1" }], event: { ...slack.event, text: "<@U1> Hello" } } });
  sockets.get("slack")!.message(envelope);
  sockets.get("slack")!.message(envelope);
  const body = Buffer.from(JSON.stringify(feishu));
  const log = "18446744073709551614";
  for (const part of [1, 0]) sockets.get("feishu")!.binary!(encodeFrame({
    method: 1, service: 42, log, seq: "1", headers: [["type", "event"], ["message_id", "m"], ["sum", "2"], ["seq", String(part)]],
    payload: part ? body.subarray(40) : body.subarray(0, 40),
  }));
  await t.waitFor(() => {
    assert.equal(replies.length, 2);
    assert.deepEqual(acknowledgments.sort(), [log, "E1", "E1"]);
  });
  const invite = replies.find(row => row.user === slack.event.user)!;
  assert.equal(invite.thread_ts, undefined);
  assert.match(JSON.stringify(invite.blocks), /"type":"link","url":"https:\/\/workspace.internal.test\/#\/platform-link\//);
  assert.match(replies.find(row => row.content)!.content!, /"urlVal":\{"url":"https:\/\/workspace.internal.test\/#\/platform-link\//);
  assert.equal(replies.find(row => row.receive_id)?.receive_id, feishu.event.sender.sender_id.open_id);
  for (const text of [invite.text!, replies.find(row => row.content)!.content!]) {
    const token = /#\/platform-link\/([\w-]{43})/.exec(text)![1];
    const preview = await ws.call("POST", routes.platformLinkRequest, { token }, member);
    assert.equal(preview.status, 200);
    const confirm = await ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: "P7D" }] }, { ...member, "if-match": String(preview.headers.etag) });
    assert.equal(confirm.status, 204);
  }
  const dm = { ...slack.event, user: "other", type: "message", channel: "D12", channel_type: "im", text: "hello" };
  sockets.get("slack")!.message(JSON.stringify({ type: "events_api", envelope_id: "E2", payload: { ...slack, api_app_id: "A1", event_id: "new", event: dm } }));
  await t.waitFor(() => assert.ok(replies.some(row => row.channel === "D12" && !row.user && row.text?.includes("#/platform-link/"))));
  // A dropped socket gets a new endpoint, and the same envelope on the new session is still taken once.
  const prior = sockets.get("slack")!;
  prior.message(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
  await t.waitFor(() => assert.notEqual(sockets.get("slack"), prior), { timeout: 10_000 });
  sockets.get("slack")!.message(envelope);
  const linked = { ...slack, api_app_id: "A1", event_id: "linked", event: { ...dm, user: slack.event.user } };
  sockets.get("slack")!.message(JSON.stringify({ type: "events_api", envelope_id: "E3", payload: linked }));
  const group = { ...feishu, event: { ...feishu.event, message: { ...feishu.event.message, message_id: "om_second", content: JSON.stringify({ text: "@_user_1 personal" }) } } };
  sockets.get("feishu")!.binary!(encodeFrame({
    method: 1, service: 42, log: "3", seq: "2", headers: [["type", "event"]], payload: Buffer.from(JSON.stringify(group)),
  }));
  await t.waitFor(() => {
    assert.ok(replies.some(row => row.channel === "D12" && row.text?.includes("Public reply")));
    assert.ok(replies.some(row => row.receive_id === feishu.event.sender.sender_id.open_id && row.content?.includes("Personal result")));
  }, { timeout: 10_000 });
  assert.equal(runs.length, 2);
  assert.ok(!replies.some(row => !row.receive_id && row.content?.includes("Personal result")));
  assert.equal(acknowledgments.filter(value => value === "E1").length, 3);
  // A second bot on the same team must never use this installation's account links.
  const beforeMismatch = sockets.get("slack")!;
  beforeMismatch.message(JSON.stringify({ type: "events_api", envelope_id: "wrong", payload: {
    ...linked, event_id: "other-bot", authorizations: [{ is_bot: true, user_id: "U2" }],
  } }));
  const oldFeishu = sockets.get("feishu")!;
  oldFeishu.close(1006, "");
  await t.waitFor(() => {
    assert.notEqual(sockets.get("slack"), beforeMismatch);
    assert.notEqual(sockets.get("feishu"), oldFeishu);
  }, { timeout: 10_000 });
  assert.ok(!acknowledgments.includes("wrong"));
  // Replaying the same Feishu message after reconnect with a different event ID must not run it again.
  sockets.get("feishu")!.binary!(encodeFrame({
    method: 1, service: 42, log: "4", seq: "3", headers: [["type", "event"]],
    payload: Buffer.from(JSON.stringify({ ...group, header: { ...group.header, event_id: "replayed" } })),
  }));
  await t.waitFor(() => assert.ok(acknowledgments.includes("4")));
  assert.equal(runs.length, 2);
  const switched = await call(ops.update.id, { id: first.id, socketMode: false });
  assert.equal(switched.state, "pending");
  assert.ok(switched.requestUrl);
  assert.deepEqual(switched.credentials.map((field: { id: string; set: boolean }) => [field.id, field.set]), [["signingSecret", false], ["botToken", true]]);
  await call(ops.update.id, { id: second.id, state: "off" });
  await keeper.round();
  await t.waitFor(() => assert.deepEqual(closed.sort(), ["feishu", "feishu", "slack", "slack", "slack"]));
});
