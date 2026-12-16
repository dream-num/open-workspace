import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { JoinAnswer } from "@open-workspace/core/call";
import { exportAs, flowDslVersion, type FlowDocument, type FlowFunction, type FlowView } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { turnStandIn } from "@open-workspace/rtc-server/testing/turn";
import { mediaStandIn } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Calls as a part of the platform (R8; docs/requirements-rtc-meet.md: RAT-01, RAT-02, RAT-28; RTC-001 to RTC-006,
 * RTC-049, RTC-050), on both databases, over HTTP and MCP: calls turned off for an organization with Chat or Meet
 * beside them, the provider and the boundary between the control plane and the media, the deployment's checks, the
 * organization's defaults and the region the media is computed in. The media service is the stand-in of
 * rtc-media.testing.ts, an engine other than mediasoup speaking the same protocol.
 */

const KEY = "rtc-platform-test-key";
const GRANT = "synthetic-grant-key-used-only-in-rtc-platform-tests";
type Engine = "sqlite" | "postgres";

async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", code => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

async function start(t: TestContext, engine: Engine, variables: Record<string, string>) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", ...variables, ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const http = async <T = any>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await app.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const refusal = async (id: string, input: object, who: Headers) => {
    const answer = await app.capability(id, input, who);
    assert.notEqual(answer.status, 200, `${id} was not refused: ${JSON.stringify(answer.body)}`);
    return { status: answer.status, code: answer.body.code as string, message: String(answer.body.message) };
  };
  /** A capability as an MCP tool: its answer, or its refusal. */
  const tool = async (id: string, input: object, who: Headers) => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who);
    assert.ok(body.result, JSON.stringify(body));
    return { refused: Boolean(body.result.isError), text: body.result.content[0].text as string, body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
  };
  const tools = async (who: Headers) => {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const { result } = (await app.mcp("tools/list", cursor ? { cursor } : {}, who)).body;
      found.push(...(result.tools as { name: string }[]).map((entry) => entry.name));
      cursor = result.nextCursor;
    } while (cursor);
    return found;
  };
  const catalog = async (who: Headers) => (await app.call("GET", "/workspace-api/capabilities", undefined, who)).body as { id: string; availability: { state: string; reason?: string } }[];
  const availability = async (id: string, who: Headers) => (await catalog(who)).find((entry) => entry.id === id)?.availability;
  const turn = (module: string, on: boolean, who: Headers) => http("workspace.module.turn", { module, on }, who);
  const setting = async (key: string, value: unknown, who: Headers) => {
    const own = ((await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who)).find((entry) => entry.key === key))?.own;
    return app.capability("admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 }, who);
  };
  return { app, http, refusal, tool, tools, catalog, availability, turn, setting };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: with Chat and RTC, turning RTC off stops calls and leaves text chat working (RAT-01)`, async (t) => {
    const matrix = await homeserver(t);
    const { app, http, refusal, tool, tools, availability, turn } = await start(t, engine, {
      WORKSPACE_MODULES: "organization,authorization,files,drive,rtc,chat", WORKSPACE_RTC_GRANT_KEY: GRANT,
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    });
    const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
    const program = await app.app("Bob's assistant", bob);

    const direct = await http("chat.conversation.create", { kind: "direct", people: ["ada"] }, bob);
    const first = await http("chat.call.start", { conversation: direct.id }, bob);
    await http("rtc.call.leave", { call: first.call.id }, bob);
    assert.ok((await tools(program.headers)).includes("rtc_call_join"));

    await turn("rtc", false, ada);
    // The capabilities programs discover follow the server's state: rtc's are not offered, and refused where asked for.
    assert.equal((await availability("rtc.call.join", bob))?.state, "not_enabled");
    assert.equal((await availability("rtc.service.get", bob))?.state, "not_enabled");
    assert.ok(!(await tools(program.headers)).some((name) => name.startsWith("rtc_")));
    assert.equal((await tool("rtc.call.list", {}, program.headers)).refused, true);
    assert.equal((await refusal("rtc.call.join", { call: first.call.id }, bob)).code, "not_enabled");
    // Chat reaches calls through the calls port, which refuses too: no call starts behind the organization's back.
    const stopped = await refusal("chat.call.start", { conversation: direct.id }, bob);
    assert.deepEqual([stopped.status, stopped.code], [403, "not_enabled"]);
    assert.match(stopped.message, /turned calls off/);
    assert.equal((await tool("chat.call.start", { conversation: direct.id }, program.headers)).refused, true);
    // The conversation offers its call refused with the reason, which its page shows on a disabled button, and programs discover it so.
    const off = await http("chat.conversation.get", { conversation: direct.id }, bob);
    assert.deepEqual([off.may.call.allowed, off.may.call.why], [false, "callsOff"]);
    assert.match(off.may.call.reason, /turned calls off/);
    assert.equal((await tool("chat.conversation.get", { conversation: direct.id }, program.headers)).body.may.call.why, "callsOff");
    const discovered = await availability("chat.call.start", bob);
    assert.equal(discovered?.state, "not_enabled");
    assert.match(discovered?.reason ?? "", /turned calls off/);
    // Text chat goes on, over HTTP and MCP.
    await http("chat.message.send", { conversation: direct.id, text: "Calls are off; text is not." }, bob);
    assert.equal((await tool("chat.message.send", { conversation: direct.id, text: "Still here." }, program.headers)).refused, false);
    const texts = (await http<{ messages: { text?: string }[] }>("chat.message.list", { conversation: direct.id }, ada)).messages.map((message) => message.text);
    assert.ok(texts.includes("Calls are off; text is not.") && texts.includes("Still here."));

    // On again, calls are what they were.
    await turn("rtc", true, ada);
    assert.equal((await availability("rtc.call.join", bob))?.state, "ready");
    assert.equal((await availability("chat.call.start", bob))?.state, "ready");
    assert.deepEqual((await http("chat.conversation.get", { conversation: direct.id }, bob)).may.call, { allowed: true });
    const again = await http("chat.call.start", { conversation: direct.id }, bob);
    assert.notEqual(again.call.id, first.call.id);
    await http("rtc.call.leave", { call: again.call.id }, bob);
    const huddle = await tool("chat.call.start", { conversation: direct.id, huddle: true }, program.headers);
    assert.equal(huddle.refused, false, huddle.text);
    assert.equal((await http("chat.conversation.get", { conversation: direct.id }, ada)).huddle, huddle.body.call.id);
    assert.deepEqual((await http("rtc.call.ringing", {}, ada)).invitations, []);
  });

  test(`${engine}: with Meet and RTC, turning RTC off stops Meet's calls and keeps its meetings (RAT-01)`, async (t) => {
    const { app, http, refusal, tool, tools, availability, turn } = await start(t, engine, { WORKSPACE_MODULES: "organization,authorization,rtc,meet", WORKSPACE_RTC_GRANT_KEY: GRANT });
    const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
    const program = await app.app("Bob's assistant", bob);
    const held = await http("meet.session.create", {}, bob);
    assert.equal((await http("meet.session.join", { code: held.meeting.code, clientKind: "page" }, bob)).join.admission.outcome, "admit");

    await turn("rtc", false, ada);
    for (const id of ["meet.session.create", "meet.session.join", "meet.call.start", "meet.message.post"]) {
      const state = await availability(id, bob);
      assert.equal(state?.state, "not_enabled", id);
      assert.match(state?.reason ?? "", /turned calls off/);
    }
    assert.equal((await availability("meet.meeting.create", bob))?.state, "ready");
    assert.equal((await refusal("meet.session.join", { code: held.meeting.code, clientKind: "page" }, bob)).code, "not_enabled");
    assert.equal((await refusal("meet.session.create", {}, bob)).code, "not_enabled");
    const listed = await tools(program.headers);
    assert.ok(listed.includes("meet_meeting_create") && !listed.includes("meet_session_create") && !listed.includes("meet_session_join"));
    assert.equal((await tool("meet.call.start", { users: ["ada"] }, program.headers)).refused, true);
    // A meeting is a business object of its own: it is made, listed and changed without calls.
    const later = await tool("meet.meeting.create", { title: "Planning" }, program.headers);
    assert.equal(later.refused, false);
    assert.ok((await http<{ meetings: { id: string }[] }>("meet.meeting.list", {}, bob)).meetings.some((meeting) => meeting.id === later.body.meeting.id));

    await turn("rtc", true, ada);
    assert.equal((await availability("meet.session.join", bob))?.state, "ready");
    assert.equal((await http("meet.session.join", { code: later.body.meeting.code, clientKind: "page" }, bob)).join.admission.outcome, "admit");
  });

  test(`${engine}: the provider declares no interoperation, the media is another process, and only administrators check it (RAT-02)`, async (t) => {
    const secret = randomBytes(32).toString("hex");
    const media = await mediaStandIn(t, secret);
    const { app, http, refusal, tool, tools } = await start(t, engine, {
      WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet", WORKSPACE_RTC_GRANT_KEY: GRANT,
      WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
      // A STUN address on a port nothing answers at, so that the check's probe is located there and nowhere else.
      WORKSPACE_RTC_TURN_URLS: "stun:127.0.0.1:9",
    });
    const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
    const program = await app.app("Bob's assistant", bob);

    // Everyone may know what calls can do; the same answer over HTTP and MCP.
    const service = await http("rtc.service.get", {}, bob);
    assert.deepEqual(service.provider, {
      id: "mediasoup", name: "Media service (mediasoup)", protocols: { signaling: "open-workspace.rtc.v1", media: 1 }, media: ["audio", "video", "screen"], interoperation: [], runs: "media-service",
    });
    assert.deepEqual(service.media, { state: "ready" });
    // STUN needs no credential: devices are given it as it is (R4).
    assert.deepEqual(service.turn, { configured: true, delivered: true });
    assert.deepEqual(service.defaults, { screenSharing: "everyone" });
    assert.deepEqual((await tool("rtc.service.get", {}, program.headers)).body, service);

    // The engine behind the protocol is whatever answers at the address: here not mediasoup, and the contracts hold.
    const checked = await http("rtc.deployment.check", {}, ada);
    const states = Object.fromEntries((checked.checks as { id: string; state: string }[]).map((entry) => [entry.id, entry.state]));
    // A stand-in that says nothing of its ports or of leases is checked for neither; only STUN, which does not answer, is set.
    assert.deepEqual(states, { provider: "ok", media: "ok", grantKey: "ok", network: "degraded", lease: "degraded", turn: "degraded", relay: "degraded" });
    assert.deepEqual(checked.node.engine, { name: "stand-in", version: "0" });
    assert.match(checked.checks[0].message, /No outside client can join its calls: not Matrix clients, SIP or the telephone network/);
    assert.equal(media.count("node.describe"), 1);
    // The service's address and secret never reach a caller.
    for (const answer of [service, checked]) {
      assert.equal(JSON.stringify(answer).includes(media.url), false);
      assert.equal(JSON.stringify(answer).includes(secret), false);
    }
    // A join gets a grant and the signaling route of the workspace, never the media service itself.
    const meeting = await http("meet.session.create", {}, bob);
    const joined = (await http<{ join: JoinAnswer }>("meet.session.join", { code: meeting.meeting.code, clientKind: "page" }, bob)).join;
    assert.deepEqual([joined.media.state, joined.signaling], ["ready", "/workspace-api/rtc/signaling"]);
    assert.equal(JSON.stringify(joined).includes(media.url), false);

    // Checking is administration: a member is refused, and an app does not have it unless administration is opened.
    assert.equal((await refusal("rtc.deployment.check", {}, bob)).code, "forbidden");
    assert.ok(!(await tools(program.headers)).includes("rtc_deployment_check"));

    // A secret the service does not share is found by the check, and is not a reason to fail a join.
    media.fail("node.describe", "lose-answer");
    const lost = await http("rtc.deployment.check", {}, ada);
    assert.equal(lost.checks.find((entry: { id: string }) => entry.id === "media").state, "failed");
    assert.equal(lost.node, undefined);
  });

  test(`${engine}: an organization's defaults and the region of the media hold, whatever the organization changes (RAT-28)`, async (t) => {
    const secret = randomBytes(32).toString("hex");
    const media = await mediaStandIn(t, secret);
    const { app, http, refusal, tool, setting } = await start(t, engine, {
      WORKSPACE_MODULES: "organization,authorization,admin,region,rtc,meet", WORKSPACE_RTC_GRANT_KEY: GRANT,
      WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
      WORKSPACE_REGION_ID: "eu-central", WORKSPACE_REGION_PROCESS_REGIONS: "eu-west", WORKSPACE_RTC_MEDIA_REGION: "eu-west",
    });
    const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
    const program = await app.app("Bob's assistant", bob);
    const join = async () => {
      const meeting = await http("meet.session.create", {}, bob);
      return { meeting, join: (await http<{ join: JoinAnswer }>("meet.session.join", { code: meeting.meeting.code, clientKind: "page" }, bob)).join };
    };

    // The deployment allows eu-west for processing, and declares the media there: calls carry media.
    const allowed = await join();
    assert.equal(allowed.join.media.state, "ready");
    assert.deepEqual((await http("rtc.service.get", {}, bob)).media, { state: "ready", region: "eu-west" });

    // The deployment's settings are not the organization's to change, and a limit is only narrowed.
    assert.notEqual((await setting("rtc.mediaRegion", "eu-central", ada)).status, 200);
    assert.notEqual((await setting("rtc.mediaUrl", "http://127.0.0.1:9", ada)).status, 200);
    assert.notEqual((await setting("region.processRegions", ["eu-west", "us-east"], ada)).status, 200);

    // The organization keeps its data in its own region: no room is placed in eu-west, the refusal is recorded, and
    // the people are in their call without media, told why, with no grant to any media.
    assert.equal((await setting("region.processRegions", [], ada)).status, 200);
    const rooms = media.count("room.create");
    const refused = await join();
    assert.equal(refused.join.media.state, "not_configured");
    assert.match(refused.join.media.reason ?? "", /without audio or video/);
    assert.deepEqual([refused.join.grant, refused.join.signaling, refused.join.admission.outcome], [undefined, undefined, "admit"]);
    assert.equal(media.count("room.create"), rooms, "no room was placed in a region the policy forbids");
    const audited = await http<{ capability: string; outcome: string; operation?: { service?: string; residency?: { action: string; region?: string } } }[]>("admin.audit.list", { capability: "region.residency.check" }, ada);
    assert.ok(audited.some((entry) => entry.operation?.service === "rtc" && entry.operation.residency?.action === "process" && entry.operation.residency.region === "eu-west"), JSON.stringify(audited));
    // What everyone and an administrator are told, over HTTP and MCP, says the same.
    const told = await tool("rtc.service.get", {}, program.headers);
    assert.deepEqual([told.body.media.state, told.body.media.region], ["not_configured", "eu-west"]);
    const region = (await http("rtc.deployment.check", {}, ada)).checks.find((entry: { id: string }) => entry.id === "region");
    assert.equal(region.state, "failed");

    // The organization's default for new calls: only hosts share a screen. A call that ran already keeps its rules.
    assert.equal((await setting("rtc.screenSharing", "hosts", ada)).status, 200);
    assert.equal((await setting("rtc.screenSharing", "anyone", ada)).status, 400);
    assert.equal((await http("rtc.service.get", {}, bob)).defaults.screenSharing, "hosts");
    const hostsOnly = await join();
    assert.equal(hostsOnly.join.call.policy.publish.screen, "hosts");
    assert.equal((await http("rtc.call.get", { call: allowed.join.call.id }, bob)).call.policy.publish.screen, "everyone");
    assert.equal((await refusal("rtc.call.get", { call: "no-such-call" }, bob)).status, 404);
  });
}

test("sqlite: a media service whose region nobody declared does not meet a policy that limits processing (RAT-28)", async (t) => {
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret);
  const { app, http } = await start(t, "sqlite", {
    WORKSPACE_MODULES: "organization,authorization,admin,region,rtc,meet", WORKSPACE_RTC_GRANT_KEY: GRANT,
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_REGION_ID: "eu-central", WORKSPACE_REGION_PROCESS_REGIONS: "eu-west",
  });
  const ada = await app.person("ada", "owner");
  const meeting = await http("meet.session.create", {}, ada);
  const joined = (await http<{ join: JoinAnswer }>("meet.session.join", { code: meeting.meeting.code, clientKind: "page" }, ada)).join;
  assert.equal(joined.media.state, "not_configured");
  assert.match(joined.media.reason ?? "", /WORKSPACE_RTC_MEDIA_REGION/);
  assert.equal(media.count("room.create"), 0);
  const checked = await http("rtc.deployment.check", {}, ada);
  assert.equal(checked.checks.find((entry: { id: string }) => entry.id === "region").state, "failed");
  // The operations view sees the media service as a place the organization's data is computed in.
  const providers = (await http<{ providers: { id: string; region?: string; processes: boolean; allowed: boolean }[] }>("region.operations.get", {}, await adminOf(app))).providers;
  assert.deepEqual(providers.filter((entry) => entry.id === "rtc.media").map(({ region, processes, allowed }) => ({ region, processes, allowed })), [{ region: undefined, processes: true, allowed: false }]);
});

/** A deployment administrator who belongs to the organization, as the operations view asks. */
async function adminOf(app: Awaited<ReturnType<typeof accountsServer>>) {
  await app.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await app.person("olga", "admin");
  await app.database.accounts.claimAdministrator("olga@example.com", "olga");
  return olga;
}

test("sqlite: flows start on calls' events and call their capabilities as steps, and checking a deployment is not a step (RTC-006)", async (t) => {
  const { app, http } = await start(t, "sqlite", { WORKSPACE_MODULES: "files,organization,authorization,admin,automation,rtc,meet" });
  const ada = await app.person("ada", "owner");
  const functions = await http<FlowFunction[]>("automation.function.list", {}, ada);
  const ids = new Set(functions.map((entry) => entry.id));
  for (const id of ["rtc.call.get", "rtc.call.end", "rtc.service.get", "meet.session.create", "meet.message.post"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("rtc.deployment.check") && !ids.has("meet.session.join"));
  const fn = (id: string) => functions.find((entry) => entry.id === id)!.name;
  const flow: FlowDocument = {
    document: { dsl: flowDslVersion, namespace: "default", name: "after-calls", version: "1.0.0", title: "After a call" },
    schedule: { on: { one: { with: { type: "rtc.call.ended" } } } },
    do: [{ read: { call: fn("rtc.call.get"), with: { call: "${ $workflow.input[0].data.call }" }, export: exportAs("read") } }],
  };
  const made = await http<FlowView>("automation.flow.create", { definition: flow }, ada);
  const checked = await http<{ findings: { severity: string; code: string; message: string }[] }>("automation.flow.verify", { id: made.id, revision: made.draftRevision }, ada);
  assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error"), []);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a deployment administrator configures and verifies the relays used by a new call (RAT-16)`, async t => {
  const secret = randomBytes(32).toString("hex"), turn = await turnStandIn({ secret, tcp: true });
  t.after(() => turn.close());
  const media = await mediaStandIn(t, secret);
  const { app, http, refusal } = await start(t, engine, { WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet",
    WORKSPACE_RTC_GRANT_KEY: GRANT, WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_TURN_URLS: "stun:localhost:3478" });
  const owner = await app.person("ada", "owner"), member = await app.person("bob", "member"), operator = await adminOf(app);
  const get = () => http("rtc.relay.get", {}, operator);
  const initial = await get(), url = "turn:127.0.0.1:" + turn.tcpPort + "?transport=tcp";
  const fields = { versions: initial.versions, urls: [url], lifetime: 600 };
  assert.equal(initial.managed, false);
  for (const person of [member, owner]) {
    assert.equal((await refusal("rtc.relay.get", {}, person)).code, "forbidden");
    assert.equal((await refusal("rtc.relay.update", { ...fields, secret }, person)).code, "forbidden");
  }
  assert.equal((await refusal("rtc.relay.update", fields, operator)).code, "invalid_input");
  const saved = await http("rtc.relay.update", { ...fields, secret }, operator);
  assert.equal(saved.managed && saved.secretSet, true);
  assert.ok(!JSON.stringify(saved).includes(secret));
  assert.deepEqual(saved.urls, [url]);
  assert.equal((await refusal("rtc.relay.update", { ...fields, secret }, operator)).code, "conflict");
  const checked = await http("rtc.deployment.check", {}, operator);
  assert.equal(checked.checks.find((row: { id: string }) => row.id === "relay").state, "ok");
  assert.ok(turn.allocations.length && turn.released.length);
  const { meeting } = await http("meet.session.create", {}, member);
  const { join } = await http<{ join: JoinAnswer }>("meet.session.join", { code: meeting.code, clientKind: "page" }, member);
  const server = join.iceServers?.find(server => server.urls.includes(url));
  assert.ok(server?.username && server.credential);
  const expires = Number(server.username.split(":")[0]) * 1000;
  assert.ok(expires > Date.now() + 580_000 && expires <= Date.now() + 601_000);
  const restored = await http("rtc.relay.update", { versions: saved.versions, inherit: true }, operator);
  assert.equal(restored.managed || restored.secretSet, false);
  assert.deepEqual(restored.urls, initial.urls);
  assert.equal((await refusal("rtc.relay.update", { ...fields, secret }, operator)).code, "conflict");
});
