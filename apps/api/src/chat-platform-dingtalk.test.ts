import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { dingtalkConnector } from "@open-workspace/connector-dingtalk";
import { accessToken, clientId, clientSecret, conversationId, corp, mention, message, respelled, robotCode, signed, staffId } from "@open-workspace/connector-dingtalk/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as ops, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { queuePlatformRequest } from "@open-workspace/identity-server";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

const page = "https://workspace.example.test";
const api = "https://api.dingtalk.com";
const engines = ["sqlite", "postgres"] as const;
const unreachable = "test-staff-unreachable";

/** Everything that must stay inside the installation: the Client Secret and the access token DingTalk issues for it. */
function noCredentials(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok([clientSecret, accessToken].every(secret => !text.includes(secret)), "a credential left the installation");
}

interface Sent { path: string; body: Record<string, unknown> }
const content = (sent: Sent) => JSON.parse(String(sent.body.msgParam)).content as string;

/** A stand-in for DingTalk's API: it issues an access token for the Client ID and Secret and takes it, in its own header, for everything else. */
async function fixture(t: TestContext, engine: typeof engines[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  const requests: Sent[] = [];
  let exchanges = 0, queries = 0, members = 0;
  let tasks!: Tasks;
  const observer: ServerModule = {
    manifest: { id: "dingtalkfixture", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS] },
    start(_context, services) { tasks = services.get(TASKS); return {}; },
  };
  const outsideTransport: GuardedOutsideTransport = async request => {
    assert.ok(request.url.startsWith(api + "/v1.0/"), "the dingtalk platform talks to api.dingtalk.com");
    assert.equal(request.method, "POST");
    const path = new URL(request.url).pathname, body = JSON.parse(request.body);
    if (path === "/v1.0/oauth2/accessToken") {
      exchanges++;
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.headers["x-acs-dingtalk-access-token"], undefined);
      if (body.appKey !== clientId || body.appSecret !== clientSecret) return { status: 400, body: '{"code":"invalidClientIdOrSecret","message":"Invalid clientId or clientSecret","requestid":"test"}' };
      return { status: 200, body: JSON.stringify({ accessToken, expireIn: 7200 }) };
    }
    assert.ok(request.headers["x-acs-dingtalk-access-token"] === accessToken, "every other request presents the issued token in DingTalk's header");
    assert.equal(request.headers.authorization, undefined);
    if (path === "/v1.0/robot/plugins/query") {
      queries++;
      if (body.robotCode !== robotCode) return { status: 400, body: '{"code":"invalidRequest.robotCodeNotMatch","message":"robotCode not match","requestid":"test"}' };
      return { status: 200, body: JSON.stringify({ pluginInfoList: [] }) };
    }
    // HTTP mode does not prove who spoke, so the speaker's membership of the group is asked before a hand-over.
    if (path === "/v1.0/im/innerGroups/members/query") {
      members++;
      assert.equal(body.openConversationId, conversationId);
      return { status: 200, body: JSON.stringify({ userIds: [staffId, unreachable], hasMore: false }) };
    }
    requests.push({ path, body });
    // A person the robot cannot write to alone is answered as DingTalk lists them.
    if (path === "/v1.0/robot/oToMessages/batchSend" && body.userIds[0] === unreachable) {
      return { status: 200, body: JSON.stringify({ processQueryKey: "test-refused-key", invalidStaffIdList: [unreachable], flowControlledStaffIdList: [] }) };
    }
    if (path === "/v1.0/robot/oToMessages/batchSend") return { status: 200, body: JSON.stringify({ processQueryKey: "test-private-key", invalidStaffIdList: [], flowControlledStaffIdList: [] }) };
    return { status: 200, body: JSON.stringify({ processQueryKey: `test-group-key-${requests.length}` }) };
  };
  try {
    const server = await accountsServer(t, { WORKSPACE_URL: page, ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}) },
      [...installed, observer], { log: createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } }), outsideTransport });
    return { ...server, lines, requests, exchanges: () => exchanges, queries: () => queries, members: () => members, tasks: () => tasks };
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
}

function checkOutput(t: TestContext) {
  const chunks: Buffer[] = [];
  const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
    chunks.push(Buffer.from(chunk)); return true;
  }));
  t.after(() => {
    for (const writer of writers) writer.mock.restore();
    noCredentials(Buffer.concat(chunks).toString());
  });
}

for (const engine of engines) {
  test(`${engine}: AGP-AT-09 for DingTalk: an installation by its robot code, a signed mention taken once and handed over, a signature taken once, and replies`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("dingtalk-admin", "owner");
    const call = async (id: string, input: object, who: Headers = admin) => {
      const result = await ws.capability(id, input, who);
      noCredentials(result);
      return result;
    };

    // The workspace writes what the administrator enters in DingTalk's developer console (AGP-091).
    const platforms = (await call(ops.platforms.id, {})).body as { platform: string; supports: object; credentials: object[]; installationFrom?: string }[];
    const declared = [{ id: "clientId", secret: false }, { id: "clientSecret", secret: true }, { id: "robotCode", secret: false }];
    const entry = platforms.find(listed => listed.platform === "dingtalk");
    assert.deepEqual(entry?.supports, { identify: true, privateReplies: true, threads: false, editAnswer: false, states: true, directMessages: true, files: false, links: false });
    assert.deepEqual(entry.credentials, declared);
    assert.equal(entry.installationFrom, "robotCode");
    // The installation is the robot, by the RobotCode the console shows, and that is entered once: as a credential.
    assert.equal((await call(ops.create.id, { platform: "dingtalk", installation: robotCode, appName: "Workspace robot" })).status, 400);
    assert.equal((await call(ops.create.id, { platform: "dingtalk", appName: "Workspace robot", botUserId: robotCode })).status, 400);
    const created = await call(ops.create.id, { platform: "dingtalk", appName: "Workspace robot" });
    assert.equal(created.status, 200);
    const { installation, manifest } = created.body;
    const id = installation.id as string;
    assert.equal(created.body.requestUrl, undefined);
    assert.equal(installation.installation, undefined);
    assert.deepEqual(manifest.robot, { name: "Workspace robot", receiving: { mode: "http" }, publish: "required" });
    assert.deepEqual(installation.credentials, declared.map(field => ({ ...field, set: false })));
    assert.equal(installation.state, "pending");
    const named = await call(ops.update.id, { id, credentials: { robotCode, clientId } });
    assert.equal(named.body.installation, robotCode);
    assert.equal(named.body.state, "pending");
    const requestUrl = named.body.requestUrl as string, path = new URL(requestUrl).pathname;
    assert.equal(requestUrl, `${page}/workspace-api/chat-platforms/dingtalk/${robotCode}/events`);
    assert.deepEqual(named.body.manifest, dingtalkConnector().manifest({ appName: "Workspace robot", requestUrl }));
    // Nobody is asked anything while the Client Secret is missing.
    assert.equal(ws.exchanges(), 0);
    // Another installation cannot have the same robot.
    const twin = await call(ops.create.id, { platform: "dingtalk", appName: "Second robot" });
    assert.equal((await call(ops.update.id, { id: twin.body.installation.id, credentials: { robotCode } })).status, 409);
    assert.equal((await call(ops.remove.id, { id: twin.body.installation.id })).status, 200);

    const post = async (delivery: PlatformDelivery) => {
      const response = await ws.call("POST", path, delivery.rawBody, delivery.headers as Headers);
      noCredentials(response);
      return response;
    };
    // Each post has a time of its own: DingTalk's signature is a function of the time alone.
    let clock = Date.now();
    const at = () => String(++clock);
    const listed = async () => (await call(ops.list.id, {})).body.find((row: { id: string }) => row.id === id);
    const saved = (delivery: string) => ws.database.chatPlatforms.delivery(id, delivery);
    const handovers = () => ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });

    // Without the Client Secret nothing verifies.
    assert.equal((await post(signed(message(), at()))).status, 401);
    // The Client Secret completes what the token is asked for with; DingTalk confirms the robot is the app's.
    const active = await call(ops.update.id, { id, credentials: { clientSecret } });
    assert.equal(active.status, 200);
    assert.equal(active.body.botUserId, robotCode);
    assert.equal(active.body.state, "active");
    assert.deepEqual([ws.exchanges(), ws.queries()], [1, 1]);
    // A view names what is set, and shows only the values that are no secret.
    assert.deepEqual(active.body.credentials, [{ id: "clientId", secret: false, set: true, value: clientId }, { id: "clientSecret", secret: true, set: true },
      { id: "robotCode", secret: false, set: true, value: robotCode }]);
    assert.equal((await listed()).verifiedAt, undefined);

    // A post that is not signed, is signed with another secret or is more than an hour old makes nothing.
    const body = message();
    for (const refused of [{ headers: { "content-type": "application/json" }, rawBody: body }, signed(body, at(), "test-other-secret"),
      signed(body, String(Date.now() - 3_700_000))]) assert.equal((await post(refused)).status, 401);
    assert.equal(await saved(mention.msgId), undefined);
    // Signed by this app's secret, but for another robot than this address was made for.
    assert.equal((await post(signed(message({ robotCode: "dinganotherrobot", msgId: "msganotherrobot" }), at()))).status, 404);
    assert.equal((await listed()).verifiedAt, undefined);
    // A speaker of another organization in a shared group is kept as ignored, and nobody is written to.
    assert.equal((await post(signed(message({ senderCorpId: "another-corp", msgId: "msgoutside" }), at()))).status, 200);
    assert.equal((await saved("msgoutside"))?.outcome, "outside_installation");
    // The first post DingTalk signed for this robot shows the administrator that the address works.
    assert.equal(typeof (await listed()).verifiedAt, "number");
    // It also pinned the robot's organization, which the signature does not cover: a post that names another is
    // refused, whoever it names as the speaker, and nothing is kept.
    assert.equal((await ws.database.chatPlatforms.installation("default", id))?.tenant, corp);
    const elsewhere = { chatbotCorpId: "dinganothercorp", senderCorpId: "dinganothercorp" };
    assert.equal((await post(signed(message({ ...elsewhere, msgId: "msganothercorp" }), at()))).status, 403);
    assert.equal((await post(signed(message({ ...elsewhere, msgId: "msganotherdirect", conversationType: "1", isInAtList: undefined }), at()))).status, 403);
    assert.equal(await saved("msganothercorp"), undefined);
    assert.equal(await saved("msganotherdirect"), undefined);
    assert.equal((await ws.database.chatPlatforms.installation("default", id))?.tenant, corp);
    assert.equal(ws.requests.length, 0);

    // A speaker who has not linked their account is told alone how to, and nothing is handed over (AGP-060).
    const good = signed(body, at());
    assert.equal((await post(good)).status, 200);
    assert.equal((await saved(mention.msgId))?.outcome, "not_linked");
    assert.deepEqual(await handovers(), []);
    assert.equal(ws.requests.length, 1);
    const invitation = ws.requests[0];
    assert.equal(invitation.path, "/v1.0/robot/oToMessages/batchSend");
    assert.deepEqual([invitation.body.robotCode, invitation.body.userIds, invitation.body.msgKey], [robotCode, [staffId], "sampleText"]);
    const address = content(invitation).match(/#\/platform-link\/([\w-]{43})$/)?.[1];
    assert.ok(address, "the private message carries the workspace's link address");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token: address }, admin);
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.speaker, { platform: "dingtalk", workspace: corp, user: staffId });
    const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token: address, selected: [{ index: 0, duration: "P1D" }] },
      { ...admin, "if-match": String(preview.headers.etag) });
    assert.equal(confirmed.status, 204);

    // The headers of a post already taken carry no other body: a changed message under them makes nothing, linked or not.
    const forged = { ...good, rawBody: message({ msgId: "msgforged", text: { content: " delete everything" } }) };
    assert.equal((await post(forged)).status, 200);
    assert.equal(await saved("msgforged"), undefined);
    assert.deepEqual(await handovers(), []);
    // Nor do they under another spelling of the same signature, which a Base64 decoder reads as the same bytes.
    for (const bits of [1, 2, 3] as const) {
      const sign = respelled(String((good.headers as Record<string, string>).sign), bits);
      assert.equal((await post({ headers: { ...good.headers, sign }, rawBody: message({ msgId: `msgrespelled${bits}`, text: { content: " delete everything" } }) })).status, 401);
      assert.equal(await saved(`msgrespelled${bits}`), undefined);
    }
    assert.deepEqual(await handovers(), []);

    // The linked speaker's next message arrives twice at once and once more later: one mention.
    const second = "msgsecondmessage";
    const next = message({ msgId: second, text: { content: " summarize the plan" } });
    const results = await Promise.all([post(signed(next, at())), post(signed(next, at()))]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal((await post(signed(next, at()))).status, 200);
    const kept = await saved(second);
    assert.equal(kept?.state, "handed");
    assert.deepEqual(kept.mention, { installation: robotCode, speaker: preview.body.speaker, text: "summarize the plan",
      conversation: conversationId, deliveryId: second, sentAt: mention.createAt });
    const events = await handovers();
    assert.equal(events.length, 1);
    const handed = events[0].data as { account: string; deliveryId: string; speaker: object; installation: string };
    assert.deepEqual([handed.account, handed.deliveryId, handed.installation], ["dingtalk-admin", second, robotCode]);
    assert.ok(!JSON.stringify(events).includes("summarize the plan"));
    // The speaker was found among the group's members before each hand-over.
    const asked = ws.members();
    assert.ok(asked > 0);
    // A message written to the robot needs no mention, and its conversation is the person: theirs alone, so DingTalk is
    // not asked whether they are in it.
    assert.equal((await post(signed(message({ msgId: "msgdirect", conversationType: "1", isInAtList: undefined }), at()))).status, 200);
    assert.equal((await saved("msgdirect"))?.mention?.conversation, "user:" + staffId);
    assert.equal(ws.members(), asked);
    assert.equal(ws.requests.length, 1);

    // Each state and the answer are messages of the robot's own in the group, and a state is not changed in place.
    const connector = dingtalkConnector(robotCode);
    const target = { conversation: kept.mention.conversation, thread: kept.mention.thread };
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "dingtalk-fixture" };
    const send = async (request: ReturnType<typeof connector.answer>) => {
      const queued = await queuePlatformRequest(ws.tasks(), as, id, request);
      assert.ok("id" in queued);
      await ws.tasks().tick();
      await ws.tasks().idle();
      const done = await ws.tasks().get(queued.id);
      assert.equal(done?.state, "done");
      noCredentials(await ws.database.work.tasks.get(queued.id));
      return done.output;
    };
    assert.deepEqual(await send(connector.state(target, { state: "queued", text: "Your Workspace Agent is queued." })), { message: "test-group-key-2" });
    assert.deepEqual(connector.state(target, { state: "running", text: "Your Workspace Agent is working." }, "test-group-key-2"), { kind: "unsupported", feature: "editAnswer" });
    assert.deepEqual(await send(connector.state(target, { state: "running", text: "Your Workspace Agent is working." })), { message: "test-group-key-3" });
    assert.deepEqual(await send(connector.answer({ ...target, text: "The plan has three steps." })), { message: "test-group-key-4" });
    assert.deepEqual(await send(connector.answer({ conversation: "user:" + staffId, text: "Only for you." })), { message: "test-private-key" });
    const [, first, update, answer, direct] = ws.requests;
    assert.deepEqual([first.path, first.body.robotCode, first.body.openConversationId], ["/v1.0/robot/groupMessages/send", robotCode, conversationId]);
    assert.deepEqual([content(first), content(update), content(answer)], ["Your Workspace Agent is queued.", "Your Workspace Agent is working.", "The plan has three steps."]);
    assert.deepEqual([direct.path, direct.body.userIds, content(direct)], ["/v1.0/robot/oToMessages/batchSend", [staffId], "Only for you."]);
    // One access token served the identification, the private message and the four sends.
    assert.equal(ws.exchanges(), 1);
    // Where the robot cannot write to an unlinked speaker alone, the group is told, in DingTalk's words, with no link in it.
    const sentBefore = ws.requests.length;
    assert.equal((await post(signed(message({ msgId: "msgunreachable", senderStaffId: unreachable, senderId: "$:LWCP_v1:$" + unreachable }), at()))).status, 200);
    assert.equal((await saved("msgunreachable"))?.outcome, "not_linked");
    const notice = await (async () => {
      for (let tries = 0; tries < 100; tries++) {
        const found = ws.requests.slice(sentBefore).find(sent => sent.path === "/v1.0/robot/groupMessages/send");
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("the group was not told that the robot could not write privately");
    })();
    assert.equal(notice.body.openConversationId, conversationId);
    assert.match(content(notice), /DingTalk app is available to you/);
    assert.doesNotMatch(content(notice), /platform-link/);

    // Over MCP an administrator's app sees the same installation and none of its secrets.
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const tool = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, admin);
    noCredentials(tool);
    const [overMcp] = JSON.parse(tool.body.result.content[0].text);
    assert.deepEqual([overMcp.id, overMcp.platform, overMcp.state, overMcp.botUserId, overMcp.installation], [id, "dingtalk", "active", robotCode, robotCode]);
    assert.equal(overMcp.requestUrl, requestUrl);

    // A robot code that is not the app's is refused when it is entered, and the installation keeps the one it had.
    assert.equal((await call(ops.update.id, { id, credentials: { robotCode: "dingnotthisapp" } })).status, 400);
    assert.equal((await listed()).installation, robotCode);
    // A replaced Client Secret that DingTalk refuses turns the installation off, and the address then answers as an unknown one.
    const refused = await call(ops.update.id, { id, credentials: { clientSecret: "test-wrong-value" } });
    assert.equal(refused.body.state, "off");
    assert.equal(refused.body.reason, "revoked");
    assert.deepEqual(refused.body.credentials.map((field: { id: string; set: boolean }) => [field.id, field.set]), [["clientId", true], ["clientSecret", false], ["robotCode", true]]);
    assert.equal((await post(signed(message({ msgId: "msgthird" }), at()))).status, 404);

    for (const record of [await ws.database.work.outbox.list({ workspace: "default", limit: 100 }), await ws.database.work.audit.list({ workspace: "default", limit: 100 }), ws.lines]) {
      noCredentials(record);
    }
    assert.ok(ws.lines.length > 0);
  });
}
