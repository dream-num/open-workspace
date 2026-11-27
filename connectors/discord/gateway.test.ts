import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { PlatformDelivery, PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { KeptChatEnd } from "@open-workspace/server-core/chat-platforms";
import { applicationId, botUserId, dmChannelId, gatewayStandIn, gatewayUrl, otherGuildId, resumeUrl, speakerId, testCredentials } from "./fixtures.ts";
import { discordConnector, discordGateway } from "./index.ts";

/*
 * The Gateway against a stand-in that speaks its frames: a mention and a direct message handed on once each, a
 * dropped connection resumed with what was dispatched meanwhile replayed, Discord's request to reconnect, a zombie
 * connection, and the refusals that end a session.
 */

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200 && !check(); i++) await wait(10);
  assert.ok(check(), what);
}

async function fixture(t: TestContext, options: Parameters<typeof gatewayStandIn>[0] = {}) {
  const gateway = await gatewayStandIn({ heartbeatMs: 200, ...options });
  t.after(() => gateway.close());
  const delivered: { delivery: PlatformDelivery; resume: string }[] = [];
  const connected: string[] = [];
  const notes: (string[] | undefined)[] = [];
  const progress: string[] = [];
  const requests: string[] = [];
  /** The people Discord answers as members of the installation's server. */
  const members = new Set<string>([speakerId]);
  let resume: string | undefined;
  const connector = discordConnector(botUserId);
  /** One hold, as a worker process runs it; `stop` aborts it as a process that stops does. */
  function hold(credentials = testCredentials) {
    const controller = new AbortController();
    const ended = discordGateway.hold({
      installation: applicationId, credentials, resume, signal: controller.signal, socket: gateway.socket, now: Date.now,
      async send(request: Extract<PlatformRequest, { kind: "request" }>): Promise<PlatformResponse> {
        requests.push(`${request.method} ${request.url}`);
        const path = request.url.slice("https://discord.com/api/v10".length);
        if (path === "/applications/@me") return { status: 200, body: JSON.stringify({ id: applicationId, bot_public: true }) };
        const user = /^\/guilds\/\d+\/members\/(\d+)$/.exec(path)?.[1];
        if (user) return members.has(user) ? { status: 200, body: JSON.stringify({ user: { id: user } }) } : { status: 404, body: JSON.stringify({ code: 10007, message: "Unknown Member" }) };
        return { status: 200, body: JSON.stringify({ url: gatewayUrl, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } }) };
      },
      async connected(point, said) { connected.push(point); notes.push(said); resume = point; },
      async progress(point) { progress.push(point); resume = point; },
      async deliver(delivery, point) {
        // The receiver verifies what the connection hands on, as it does any delivery.
        assert.ok(connector.verify(delivery, testCredentials, Date.now()));
        delivered.push({ delivery, resume: point });
        resume = point;
      },
    }).then((end: KeptChatEnd) => {
      if (end.resume !== undefined) resume = end.resume ?? undefined;
      return end;
    });
    return { ended, stop: (why = "stopping") => controller.abort(why) };
  }
  const read = () => delivered.map(({ delivery }) => connector.read(delivery)).map(event => event.kind === "mention" ? event.mention.deliveryId : event.kind);
  const scopes = () => delivered.map(({ delivery }) => delivery.headers["x-discord-gateway-scope"]);
  return { gateway, hold, delivered, connected, notes, progress, requests, members, read, scopes, resume: () => resume, setResume: (value: string) => { resume = value; } };
}

test("Discord's Gateway: identified, a mention and a direct message handed on once, other dispatches passed over", async t => {
  const ws = await fixture(t);
  const held = ws.hold();
  await until(() => ws.connected.length === 1, "READY makes it connected");
  assert.deepEqual(ws.requests, ["GET https://discord.com/api/v10/applications/@me", "GET https://discord.com/api/v10/gateway/bot"]);
  // Discord says the bot is public, and the connection tells the workspace so.
  assert.deepEqual(ws.notes, [["public_bot"]]);
  assert.ok(ws.gateway.opened[0].startsWith(gatewayUrl + "/?v=10&encoding=json"));
  assert.equal(ws.gateway.counts.identified, 1);
  ws.gateway.message({ id: "1400000000000000001" });
  ws.gateway.other();
  ws.gateway.message({ id: "1400000000000000002", guild: null, channel: dmChannelId, content: "what changed today?" });
  // Not for the bot: no mention of it; and a bot's own message.
  ws.gateway.message({ id: "1400000000000000003", content: "hello all", mentions: [] });
  ws.gateway.message({ id: "1400000000000000004", guild: null, channel: dmChannelId, author: { id: botUserId, username: "workspace", bot: true } });
  // A mention in another server, and a direct message from someone of none of the installation's servers.
  ws.gateway.message({ id: "1400000000000000005", guild: otherGuildId });
  ws.gateway.message({ id: "1400000000000000006", guild: null, channel: dmChannelId, author: { id: "1400000000000000099", username: "stranger" }, content: "hi" });
  await until(() => ws.delivered.length === 4, "four messages handed on");
  assert.deepEqual(ws.read(), ["1400000000000000001", "1400000000000000002", "ignored", "1400000000000000006"]);
  assert.deepEqual(ws.scopes(), ["inside", "inside", "outside", "unknown"]);
  // Each message's resume point is its own sequence number.
  assert.deepEqual(ws.delivered.map(({ resume }) => JSON.parse(resume).seq), [2, 4, 7, 8]);
  // What was passed over moves the resume point at a heartbeat's acknowledgement.
  ws.gateway.other();
  await until(() => ws.progress.some(point => JSON.parse(point).seq === 9), "the point written past what was passed over");
  // Heartbeats are answered: the connection stays.
  await wait(500);
  assert.ok(ws.gateway.counts.heartbeats >= 2);
  assert.equal(ws.gateway.connected(), 1);
  held.stop();
  const end = await held.ended;
  // Closed with a code that keeps the session, so that another process resumes it.
  assert.equal(end.reason, "dropped");
  assert.equal(JSON.parse(end.resume!).session, ws.gateway.session());
  assert.equal(JSON.parse(end.resume!).seq, 9);
  // Closed with 4000: the session stays for the next holder.
  await until(() => ws.gateway.closes.length === 1, "closed");
  assert.deepEqual(ws.gateway.closes, [4000]);
});

test("Discord's Gateway: a dropped connection resumes, and what was dispatched meanwhile arrives once", async t => {
  const ws = await fixture(t);
  let held = ws.hold();
  await until(() => ws.connected.length === 1, "connected");
  ws.gateway.message({ id: "1400000000000000001" });
  await until(() => ws.delivered.length === 1, "first message");
  ws.gateway.drop();
  assert.equal((await held.ended).reason, "dropped");
  // While nobody holds the session, Discord keeps what is dispatched to it.
  ws.gateway.message({ id: "1400000000000000002" });
  held = ws.hold();
  await until(() => ws.connected.length === 2, "resumed");
  assert.equal(ws.gateway.counts.resumed, 1);
  assert.equal(ws.gateway.counts.identified, 1, "a resume identifies nobody anew");
  assert.ok(ws.gateway.opened[1].startsWith(resumeUrl + "/?v=10&encoding=json"), "a resume goes to READY's resume_gateway_url");
  await until(() => ws.delivered.length === 2, "the missed message replayed");
  assert.deepEqual(ws.read(), ["1400000000000000001", "1400000000000000002"]);

  // Discord's request to reconnect ends the connection, which resumes again.
  ws.gateway.reconnect();
  assert.equal((await held.ended).reason, "dropped");
  held = ws.hold();
  await until(() => ws.gateway.counts.resumed === 2, "resumed after op 7");
  // A zombie: heartbeats are no longer acknowledged, so the connection is closed and resumed.
  ws.gateway.silence();
  const zombie = await held.ended;
  assert.equal(zombie.reason, "dropped");
  assert.ok(zombie.resume);
  ws.gateway.silence(false);
  held = ws.hold();
  await until(() => ws.gateway.counts.resumed === 3, "resumed after a zombie");
  assert.deepEqual(ws.read(), ["1400000000000000001", "1400000000000000002"], "nothing handed on twice");
  held.stop();
  await held.ended;
});

test("Discord's Gateway: a refused token and another application end the session", async t => {
  const refused = await fixture(t, { token: "another-token" });
  const end = await refused.hold().ended;
  assert.deepEqual([end.reason, end.refused, end.resume], ["rejected", true, null]);
  assert.equal(refused.connected.length, 0);

  const foreign = await fixture(t, { application: "1300000000000000999" });
  const wrong = await foreign.hold().ended;
  assert.deepEqual([wrong.reason, wrong.resume], ["another_application", null]);
  assert.ok(wrong.afterMs! >= 60_000);
  assert.equal(foreign.connected.length, 0);
});

test("Discord's Gateway: a resume the Gateway refuses starts a new session", async t => {
  const ws = await fixture(t);
  const held = ws.hold();
  await until(() => ws.connected.length === 1, "connected");
  held.stop();
  const end = await held.ended;
  const point = JSON.parse(end.resume!);
  // As if the session had timed out: the next resume names one the Gateway does not know.
  const stale = await fixture(t);
  const session = JSON.stringify({ ...point, session: "session-unknown" });
  const controller = new AbortController();
  const refused = await discordGateway.hold({
    installation: applicationId, credentials: testCredentials, resume: session, signal: controller.signal, socket: stale.gateway.socket, now: Date.now,
    send: async () => ({ status: 500, body: "" }), connected: async () => undefined, deliver: async () => undefined, progress: async () => undefined,
  });
  assert.equal(stale.gateway.counts.invalid, 1);
  assert.equal(refused.resume, null, "Invalid Session with d false: the next connection identifies");
  assert.ok(refused.afterMs! >= 1_000 && refused.afterMs! <= 5_000);
});

test("Discord's Gateway: an installation no longer wanted ends its session; a resume address not Discord's starts a new one", async t => {
  const ws = await fixture(t);
  let held = ws.hold();
  await until(() => ws.connected.length === 1, "connected");
  held.stop("unwanted");
  const end = await held.ended;
  assert.equal(end.resume, null, "nothing is left to resume");
  await until(() => ws.gateway.closes.length === 1, "closed");
  assert.deepEqual(ws.gateway.closes, [1000]);
  // A resume point whose address is not Discord's is not followed: a new session is identified at once.
  ws.setResume(JSON.stringify({ session: "session-1", url: "wss://gateway.example.test", seq: 1, bot: botUserId }));
  held = ws.hold();
  await until(() => ws.connected.length === 2, "connected anew");
  assert.equal(ws.gateway.counts.identified, 2);
  assert.ok(ws.gateway.opened.every(url => url.startsWith("wss://gateway")), "only Discord's hosts were opened");
  assert.ok(!ws.gateway.opened.some(url => url.includes("example.test")));
  held.stop();
  await held.ended;
});
