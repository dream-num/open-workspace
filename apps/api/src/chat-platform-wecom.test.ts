import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { directConversation, wecomConnector } from "@open-workspace/connector-wecom";
import { accessToken, agentId, challenge, chatId, corpId, directMessageXml, encodingAesKey, groupMessageXml, groupRobotXml, otherEncodingAesKey, secondSpeakerUser, secret, signed, speakerUser, token } from "@open-workspace/connector-wecom/testing";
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
const api = "https://qyapi.weixin.qq.com";
const engines = ["sqlite", "postgres"] as const;
const unreachableUser = "wangwu_out_of_scope";

/** None of WeCom's secret credentials or its issued access_token may leave the installation. */
function noCredentials(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok([secret, token, encodingAesKey, accessToken].every(item => !text.includes(item)), "a WeCom secret leaked outside the installation");
}

interface Sent { path: string; body: Record<string, unknown> }

/**
 * Local stand-in WeCom HTTP server: serves `cgi-bin/gettoken`, `cgi-bin/agent/get`, `cgi-bin/message/send`,
 * and `cgi-bin/appchat/send` over real HTTP, while `outsideTransport` enforces that every outbound call targets
 * `https://qyapi.weixin.qq.com/cgi-bin/` with no `Authorization` header.
 */
async function fixture(t: TestContext, engine: typeof engines[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  const requests: Sent[] = [];
  let exchanges = 0;
  let agentLookups = 0;
  let tasks!: Tasks;

  const standIn = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const raw = Buffer.concat(chunks).toString("utf8");
      const respond = (status: number, body: object) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === "/cgi-bin/gettoken") {
        exchanges++;
        if (req.method !== "GET") return respond(405, { errcode: 40001, errmsg: "method not allowed" });
        const cid = url.searchParams.get("corpid");
        const sec = url.searchParams.get("corpsecret");
        if (cid !== corpId || sec !== secret) return respond(200, { errcode: 40001, errmsg: "invalid credential" });
        return respond(200, { errcode: 0, errmsg: "ok", access_token: accessToken, expires_in: 7200 });
      }

      if (url.searchParams.get("access_token") !== accessToken) {
        return respond(200, { errcode: 40014, errmsg: "invalid access_token" });
      }

      if (url.pathname === "/cgi-bin/agent/get") {
        agentLookups++;
        const requestedAgent = url.searchParams.get("agentid");
        if (requestedAgent !== agentId) return respond(200, { errcode: 301002, errmsg: "not allow operate with other agent" });
        return respond(200, { errcode: 0, errmsg: "ok", agentid: Number(agentId), name: "Workspace WeCom" });
      }

      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      requests.push({ path: url.pathname, body });

      if (url.pathname === "/cgi-bin/message/send") {
        if (body.touser === unreachableUser) {
          return respond(200, { errcode: 0, errmsg: "ok", invaliduser: unreachableUser });
        }
        return respond(200, { errcode: 0, errmsg: "ok", msgid: `wecom_dm_${requests.length}` });
      }

      if (url.pathname === "/cgi-bin/appchat/send") {
        return respond(200, { errcode: 0, errmsg: "ok" });
      }

      return respond(404, { errcode: 404, errmsg: "not found" });
    });
  });

  await new Promise<void>(resolve => standIn.listen(0, "127.0.0.1", () => resolve()));
  const { port } = standIn.address() as AddressInfo;
  t.after(() => new Promise<void>(resolve => standIn.close(() => resolve())));

  const observer: ServerModule = {
    manifest: { id: "wecomfixture", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS] },
    start(_context, services) { tasks = services.get(TASKS); return {}; },
  };

  const outsideTransport: GuardedOutsideTransport = async request => {
    assert.ok(request.url.startsWith(api + "/cgi-bin/"), "the wecom platform talks only to qyapi.weixin.qq.com");
    assert.equal(request.headers.authorization, undefined, "WeCom uses access_token query param, never Authorization header");
    const target = new URL(request.url);
    const localUrl = `http://127.0.0.1:${port}${target.pathname}${target.search}`;
    const response = await fetch(localUrl, {
      method: request.method,
      headers: request.headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });
    return { status: response.status, body: await response.text() };
  };

  try {
    const server = await accountsServer(t, { WORKSPACE_URL: page, ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}) },
      [...installed, observer], { log: createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } }), outsideTransport });
    return { ...server, lines, requests, exchanges: () => exchanges, agentLookups: () => agentLookups, tasks: () => tasks };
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

function queryUrl(path: string, query?: PlatformDelivery["query"]): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (typeof value === "string") params.append(key, value);
    else if (Array.isArray(value)) for (const entry of value) params.append(key, entry);
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

for (const engine of engines) {
  test(`${engine}: AGP-AT-09 for WeCom: GET echostr verification, signed+encrypted XML mentions, two linked speakers, replies and MCP`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("wecom-admin", "owner");
    const secondMember = await ws.person("wecom-member", "member");
    const call = async (id: string, input: object, who: Headers = admin) => {
      const result = await ws.capability(id, input, who);
      noCredentials(result);
      return result;
    };

    // 1. Platform discovery & manifest generation (AGP-091).
    const platforms = (await call(ops.platforms.id, {})).body as { platform: string; supports: object; credentials: object[]; installationFrom?: string }[];
    const declared = [
      { id: "corpId", secret: false },
      { id: "agentId", secret: false },
      { id: "secret", secret: true },
      { id: "token", secret: true },
      { id: "encodingAesKey", secret: true },
    ];
    const entry = platforms.find(listed => listed.platform === "wecom");
    assert.deepEqual(entry?.supports, {
      identify: true, privateReplies: true, threads: false, editAnswer: false,
      states: true, directMessages: true, files: false, links: false,
    });
    assert.deepEqual(entry?.credentials, declared);
    assert.equal(entry?.installationFrom, "corpId");

    // Installation id comes from corpId credential; specifying it on create is refused.
    assert.equal((await call(ops.create.id, { platform: "wecom", installation: corpId, appName: "Workspace WeCom" })).status, 400);
    const created = await call(ops.create.id, { platform: "wecom", appName: "Workspace WeCom" });
    assert.equal(created.status, 200);
    const { installation, manifest } = created.body;
    const id = installation.id as string;
    assert.equal(created.body.requestUrl, undefined);
    assert.equal(installation.installation, undefined);
    assert.equal(manifest.callback.url, undefined);
    assert.equal(installation.state, "pending");

    // Entering corpId reveals the callback URL and prevents duplicate corpId across installations.
    const named = await call(ops.update.id, { id, credentials: { corpId } });
    assert.equal(named.body.installation, corpId);
    assert.equal(named.body.state, "pending");
    const requestUrl = named.body.requestUrl as string;
    const path = new URL(requestUrl).pathname;
    assert.equal(requestUrl, `${page}/workspace-api/chat-platforms/wecom/${corpId}/events`);
    assert.deepEqual(named.body.manifest, wecomConnector().manifest({ appName: "Workspace WeCom", requestUrl }));

    const twin = await call(ops.create.id, { platform: "wecom", appName: "Duplicate WeCom" });
    assert.equal((await call(ops.update.id, { id: twin.body.installation.id, credentials: { corpId } })).status, 409);
    assert.equal((await call(ops.remove.id, { id: twin.body.installation.id })).status, 200);

    const getChallenge = async (delivery: PlatformDelivery) => {
      const response = await ws.call("GET", queryUrl(path, delivery.query), undefined, delivery.headers as Headers);
      noCredentials(response);
      return response;
    };
    const postEvent = async (delivery: PlatformDelivery) => {
      const response = await ws.call("POST", queryUrl(path, delivery.query), delivery.rawBody, delivery.headers as Headers);
      noCredentials(response);
      return response;
    };
    const nowSec = () => String(Math.floor(Date.now() / 1000));
    const listed = async () => (await call(ops.list.id, {})).body.find((row: { id: string }) => row.id === id);
    const saved = (delivery: string) => ws.database.chatPlatforms.delivery(id, delivery);
    const handovers = () => ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });

    // 2. GET callback URL verification (echostr) — refused until token & encodingAesKey match and CorpID matches.
    // Non-GET platforms (such as Slack and DingTalk) reject GET up front with 405 before touching keys, secrets or DB.
    assert.equal((await ws.call("GET", "/workspace-api/chat-platforms/slack/T_TEST/events")).status, 405);
    assert.equal((await ws.call("GET", "/workspace-api/chat-platforms/dingtalk/dingrobot/events")).status, 405);

    assert.equal((await getChallenge(challenge("verify_me_123", { timestamp: nowSec() }))).status, 401);
    assert.equal((await call(ops.update.id, { id, credentials: { token, encodingAesKey } })).body.state, "pending");
    // Wrong token signature, expired timestamp, wrong EncodingAESKey, and wrong CorpID are all refused.
    assert.equal((await getChallenge(challenge("verify_me_123", { timestamp: nowSec(), token: "wrong-token" }))).status, 401);
    assert.equal((await getChallenge(challenge("verify_me_123", { timestamp: String(Math.floor(Date.now() / 1000) - 301) }))).status, 401);
    assert.equal((await getChallenge(challenge("verify_me_123", { timestamp: nowSec(), encodingAesKey: otherEncodingAesKey }))).status, 401);
    assert.equal((await getChallenge(challenge("verify_me_123", { timestamp: nowSec(), receiveId: "ww_wrong_corp" }))).status, 401);
    // A signed GET whose decrypted echostr is empty or whitespace is rejected with 405 and does not set verifiedAt.
    assert.equal((await getChallenge(challenge("", { timestamp: nowSec() }))).status, 405);
    assert.equal((await getChallenge(challenge("   ", { timestamp: nowSec() }))).status, 405);
    assert.equal((await listed()).verifiedAt, undefined);

    const verifiedChallenge = await getChallenge(challenge("verify_me_123", { timestamp: nowSec() }));
    assert.equal(verifiedChallenge.status, 200);
    assert.equal(verifiedChallenge.body, "verify_me_123");
    assert.match(String(verifiedChallenge.headers["content-type"]), /^text\/plain/);
    assert.equal(typeof (await listed()).verifiedAt, "number");

    // 3. Entering agentId and secret exchanges for access_token, identifies the app, and activates the installation.
    assert.equal(ws.exchanges(), 0);
    const active = await call(ops.update.id, { id, credentials: { agentId, secret } });
    assert.equal(active.status, 200);
    assert.equal(active.body.botUserId, agentId);
    assert.equal(active.body.state, "active");
    assert.deepEqual([ws.exchanges(), ws.agentLookups()], [1, 1]);
    assert.deepEqual(active.body.credentials, [
      { id: "corpId", secret: false, set: true, value: corpId },
      { id: "agentId", secret: false, set: true, value: agentId },
      { id: "secret", secret: true, set: true },
      { id: "token", secret: true, set: true },
      { id: "encodingAesKey", secret: true, set: true },
    ]);

    // 4. Invalid signature, altered ciphertext, wrong CorpID, mismatched <ToUserName>, and replay window are refused.
    const firstMsgId = "5000000000000001";
    const groupXml = groupMessageXml({ msgId: firstMsgId, createTime: nowSec() });
    const goodFirst = signed(groupXml, { timestamp: nowSec() });
    const badSig = signed(groupXml, { timestamp: nowSec(), token: "wrong-token" });
    const badKey = signed(groupXml, { timestamp: nowSec(), encodingAesKey: otherEncodingAesKey });
    const wrongReceiveCorp = signed(groupXml, { timestamp: nowSec(), receiveId: "ww_other_corp" });
    const wrongInnerCorp = signed(groupMessageXml({ msgId: firstMsgId, corp: "ww_other_corp", createTime: nowSec() }), { timestamp: nowSec() });
    const replayedOld = signed(groupXml, { timestamp: String(Math.floor(Date.now() / 1000) - 301) });
    const tampered = { ...goodFirst, rawBody: signed(groupMessageXml({ msgId: firstMsgId, content: "tampered", createTime: nowSec() }), { timestamp: nowSec() }).rawBody };
    for (const bad of [badSig, badKey, wrongReceiveCorp, wrongInnerCorp, replayedOld, tampered]) {
      assert.equal((await postEvent(bad)).status, 401);
    }
    assert.equal(await saved(firstMsgId), undefined);

    // 5. Unlinked speaker gets private link invitation via cgi-bin/message/send, and confirms link (AGP-060).
    assert.equal((await postEvent(goodFirst)).status, 200);
    assert.equal((await saved(firstMsgId))?.outcome, "not_linked");
    assert.deepEqual(await handovers(), []);
    assert.equal(ws.requests.length, 1);
    const invite1 = ws.requests[0];
    assert.equal(invite1.path, "/cgi-bin/message/send");
    assert.equal(invite1.body.touser, speakerUser);
    assert.equal(invite1.body.agentid, Number(agentId));
    const linkSecret1 = String((invite1.body.text as { content: string }).content).match(/#\/platform-link\/([\w-]{43})$/)?.[1];
    assert.ok(linkSecret1, "private invitation carries a workspace link token");
    const preview1 = await ws.call("POST", routes.platformLinkRequest, { token: linkSecret1 }, admin);
    assert.equal(preview1.status, 200);
    assert.deepEqual(preview1.body.speaker, { platform: "wecom", workspace: corpId, user: speakerUser });
    assert.equal((await ws.call("POST", routes.platformLinkConfirm, { token: linkSecret1, selected: [{ index: 0, duration: "P1D" }] },
      { ...admin, "if-match": String(preview1.headers.etag) })).status, 204);

    // 6. Second speaker links to a different workspace account (AGP-AT-03 inside AGP-AT-09).
    const secondInviteId = "5000000000000002";
    assert.equal((await postEvent(signed(groupMessageXml({ from: secondSpeakerUser, msgId: secondInviteId, createTime: nowSec() }), { timestamp: nowSec() }))).status, 200);
    assert.equal(ws.requests.length, 2);
    const invite2 = ws.requests[1];
    assert.equal(invite2.body.touser, secondSpeakerUser);
    const linkSecret2 = String((invite2.body.text as { content: string }).content).match(/#\/platform-link\/([\w-]{43})$/)?.[1];
    assert.ok(linkSecret2);
    const preview2 = await ws.call("POST", routes.platformLinkRequest, { token: linkSecret2 }, secondMember);
    assert.equal(preview2.status, 200);
    assert.equal((await ws.call("POST", routes.platformLinkConfirm, { token: linkSecret2, selected: [{ index: 0, duration: "P1D" }] },
      { ...secondMember, "if-match": String(preview2.headers.etag) })).status, 204);

    // 7. Linked speaker 1 sends concurrent duplicate group mentions -> deduplicated to exactly one handover.
    const linkedMsg1 = "5000000000000003";
    const linkedXml1 = groupMessageXml({ from: speakerUser, msgId: linkedMsg1, content: "@Workspace summarize Q4", createTime: nowSec() });
    const concurrent = await Promise.all([postEvent(signed(linkedXml1, { timestamp: nowSec() })), postEvent(signed(linkedXml1, { timestamp: nowSec() }))]);
    assert.deepEqual(concurrent.map(r => r.status), [200, 200]);
    assert.equal((await postEvent(signed(linkedXml1, { timestamp: nowSec() }))).status, 200);

    // Linked speaker 2 sends a group robot mention -> handed over under speaker 2's own account.
    const linkedMsg2 = "5000000000000004";
    assert.equal((await postEvent(signed(groupRobotXml({ from: secondSpeakerUser, msgId: linkedMsg2, content: "@Workspace my sales", createTime: nowSec() }), { timestamp: nowSec() }))).status, 200);

    // Linked speaker 1 sends a direct message to the app -> directMessage: true, conversation: user:<UserId>.
    const dmMsg = "5000000000000005";
    assert.equal((await postEvent(signed(directMessageXml({ from: speakerUser, msgId: dmMsg, content: "private check", createTime: nowSec() }), { timestamp: nowSec() }))).status, 200);

    const kept1 = await saved(linkedMsg1);
    const kept2 = await saved(linkedMsg2);
    const keptDm = await saved(dmMsg);
    assert.equal(kept1?.state, "handed");
    assert.equal(kept2?.state, "handed");
    assert.equal(keptDm?.state, "handed");
    assert.equal(keptDm?.mention?.conversation, `${directConversation}${speakerUser}`);
    assert.equal(keptDm?.mention?.directMessage, true);

    const allHandovers = await handovers();
    assert.equal(allHandovers.length, 3);
    const byDelivery = new Map(allHandovers.map(evt => {
      const data = evt.data as { deliveryId: string; account: string; speaker: { user: string } };
      return [data.deliveryId, data];
    }));
    assert.equal(byDelivery.get(linkedMsg1)?.account, "wecom-admin");
    assert.equal(byDelivery.get(linkedMsg2)?.account, "wecom-member");
    assert.equal(byDelivery.get(dmMsg)?.account, "wecom-admin");
    assert.ok(!JSON.stringify(allHandovers).includes("summarize Q4"));

    // 8. Outbound replies & states via queuePlatformRequest: group -> appchat/send, direct -> message/send, cached access_token reused.
    const connector = wecomConnector(agentId);
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "wecom-fixture" };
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

    assert.deepEqual(await send(connector.state({ conversation: chatId }, { state: "queued", text: "Your Workspace Agent is queued." })), { message: `appchat:${chatId}` });
    assert.deepEqual(connector.state({ conversation: chatId }, { state: "running", text: "Working" }, `appchat:${chatId}`), { kind: "unsupported", feature: "editAnswer" });
    assert.deepEqual(await send(connector.answer({ conversation: chatId, text: "The plan has three steps." })), { message: `appchat:${chatId}` });
    assert.deepEqual(await send(connector.answer({ conversation: `${directConversation}${speakerUser}`, text: "Direct reply only for you." })), { message: "wecom_dm_5" });

    const [, , stateSent, groupSent, dmSent] = ws.requests;
    assert.equal(stateSent.path, "/cgi-bin/appchat/send");
    assert.deepEqual(stateSent.body, { chatid: chatId, msgtype: "text", text: { content: "Your Workspace Agent is queued." } });
    assert.equal(groupSent.path, "/cgi-bin/appchat/send");
    assert.deepEqual(groupSent.body, { chatid: chatId, msgtype: "text", text: { content: "The plan has three steps." } });
    assert.equal(dmSent.path, "/cgi-bin/message/send");
    assert.deepEqual(dmSent.body, { touser: speakerUser, msgtype: "text", agentid: Number(agentId), text: { content: "Direct reply only for you." } });
    // One cached access_token served identification, both private link invitations, and all three queued sends.
    assert.equal(ws.exchanges(), 1);

    // 9. When private link message fails with invaliduser (outside app scope), neutral notice is posted to group with no link.
    const beforeUnreachable = ws.requests.length;
    const unreachableMsgId = "5000000000000006";
    assert.equal((await postEvent(signed(groupMessageXml({ from: unreachableUser, msgId: unreachableMsgId, createTime: nowSec() }), { timestamp: nowSec() }))).status, 200);
    assert.equal((await saved(unreachableMsgId))?.outcome, "not_linked");
    const notice = await (async () => {
      for (let tries = 0; tries < 100; tries++) {
        const found = ws.requests.slice(beforeUnreachable).find(req => req.path === "/cgi-bin/appchat/send");
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("neutral notice was not posted when private WeCom message failed with invaliduser");
    })();
    assert.equal(notice.body.chatid, chatId);
    const noticeText = String((notice.body.text as { content: string }).content);
    assert.match(noticeText, /WeCom app's visible scope/);
    assert.doesNotMatch(noticeText, /platform-link/);

    // 10. MCP administration tool lists active WeCom installation without leaking any secret.
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const mcpResult = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, admin);
    noCredentials(mcpResult);
    const [overMcp] = JSON.parse(mcpResult.body.result.content[0].text);
    assert.deepEqual([overMcp.id, overMcp.platform, overMcp.state, overMcp.botUserId, overMcp.installation], [id, "wecom", "active", agentId, corpId]);
    assert.equal(overMcp.requestUrl, requestUrl);

    // 11. Wrong agentId is rejected without revoking secret; invalid secret turns installation off as revoked.
    assert.equal((await call(ops.update.id, { id, credentials: { agentId: "1000099" } })).status, 400);
    assert.equal((await listed()).state, "active");

    const revoked = await call(ops.update.id, { id, credentials: { secret: "wrong-wecom-secret" } });
    assert.equal(revoked.body.state, "off");
    assert.equal(revoked.body.reason, "revoked");
    assert.deepEqual(revoked.body.credentials.map((field: { id: string; set: boolean }) => [field.id, field.set]), [
      ["corpId", true], ["agentId", true], ["secret", false], ["token", true], ["encodingAesKey", true],
    ]);
    assert.equal((await postEvent(signed(groupMessageXml({ msgId: "5000000000000007", createTime: nowSec() }), { timestamp: nowSec() }))).status, 404);

    // 12. Outbox, audit, and server logs contain no secrets.
    for (const record of [
      await ws.database.work.outbox.list({ workspace: "default", limit: 100 }),
      await ws.database.work.audit.list({ workspace: "default", limit: 100 }),
      ws.lines,
    ]) {
      noCredentials(record);
    }
    assert.ok(ws.lines.length > 0);
  });
}
