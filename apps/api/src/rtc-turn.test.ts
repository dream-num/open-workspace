import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { turnStandIn } from "@open-workspace/rtc-server/testing/turn";
import { CALLS, type Calls } from "@open-workspace/server-core/calls";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mediaStandIn } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * BP43 — Meetings through company networks (TURN relay) (TRN-001 to TRN-003; TRN-AT-01).
 * Dual-DB (SQLite + PostgreSQL) HTTP and MCP verification of:
 * - Admin relay configuration (`rtc.relay.get`, `rtc.relay.update`) with sealed secret & SSRF validation
 * - Admin TURN connectivity probe (`rtc.turn.test`) over HTTP & MCP against local UDP + TCP stand-in relays
 * - Non-admin refusal (`403 forbidden`) and unconfigured-host secret isolation
 * - Per-device pre-call network check (`rtc.network.check`) over HTTP & MCP with bounded HMAC-SHA1 credentials
 *   and forced `iceTransportPolicy: "relay"`
 * - Refusal (`not_enabled`) when the organization turns Calls off.
 */

const TURN_SECRET = "synthetic-bp43-turn-secret-at-least-32-bytes-long";
const context = (id: string): ExecutionContext => ({
  workspace: "default",
  actor: { id, name: id, kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: randomUUID(),
});

async function setup(t: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const mediaSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret, {
    addresses: ["203.0.113.10"],
    protocols: ["udp", "tcp"],
    ports: { first: 44000, last: 44001 },
    webRtcServer: true,
  });
  let calls!: Calls;
  const fixture: ServerModule = {
    manifest: { id: "turnfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      calls.origin({
        type: "turnfixture.room",
        async admit() {
          return { outcome: "admit", role: "host", source: "room.member", reason: "Allowed" };
        },
      });
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-bp43-turn-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,rtc,turnfixture",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    ...variables,
  }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  await app.database.accounts.addAdministrator("olga@example.com", Date.now());
  const operator = await app.person("olga", "owner");
  await app.database.accounts.claimAdministrator("olga@example.com", "olga");
  const orgAdmin = await app.person("orgadmin", "admin");
  const member = await app.person("ada", "member");
  const http = async <T = any>(id: string, input: object, headers: Headers): Promise<T> => {
    const res = await app.capability(id, input, headers);
    assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const refusal = async (id: string, input: object, headers: Headers) => {
    const res = await app.capability(id, input, headers);
    assert.notEqual(res.status, 200, `${id} should have been refused`);
    return { status: res.status, code: (res.body as { code?: string })?.code, body: res.body };
  };
  const tool = async <T = any>(id: string, input: object, headers: Headers): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers);
    assert.ok(body.result && !body.result.isError, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text) as T;
  };
  return { app, port, calls, operator, orgAdmin, member, http, refusal, tool };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP43 TURN relay test, SSRF checks, per-device network check, and MCP parity (TRN-AT-01)`, async (t) => {
    const turn = await turnStandIn({ secret: TURN_SECRET });
    t.after(() => turn.close());
    const unconfiguredTurn = await turnStandIn({ secret: "different-external-host-secret-not-shared", host: "::1", udp: false });
    t.after(() => unconfiguredTurn.close());
    // UDP port that silently drops packets (simulates corporate firewall blocking UDP).
    const silentUdp = createSocket("udp4");
    await new Promise<void>((resolve) => silentUdp.bind(0, "127.0.0.1", resolve));
    t.after(() => silentUdp.close());

    const { app, calls, operator, orgAdmin, member, http, refusal, tool } = await setup(t, engine);
    const memberApp = await app.app("Ada's assistant", member);

    // 1. Unauthenticated callers get 401; non-admin and org-only admin get 403 on rtc.turn.test and rtc.relay.*.
    assert.equal((await refusal("rtc.turn.test", {}, {})).status, 401);
    assert.equal((await refusal("rtc.network.check", {}, {})).status, 401);
    assert.equal((await refusal("rtc.turn.test", {}, member)).status, 403);
    assert.equal((await refusal("rtc.turn.test", {}, orgAdmin)).status, 403);
    assert.equal((await refusal("rtc.relay.get", {}, member)).status, 403);
    assert.equal((await refusal("rtc.relay.get", {}, orgAdmin)).status, 403);

    // 2. SSRF metadata/link-local addresses are refused on both rtc.relay.update and rtc.turn.test.
    const initial = await http("rtc.relay.get", {}, operator);
    assert.equal((await refusal("rtc.relay.update", {
      versions: initial.versions,
      urls: ["turn:169.254.169.254:3478?transport=tcp"],
      lifetime: 600,
      secret: TURN_SECRET,
    }, operator)).code, "invalid_input");
    assert.equal((await refusal("rtc.turn.test", {
      urls: ["turn:metadata.google.internal:3478?transport=tcp"],
    }, operator)).code, "invalid_input");
    assert.equal((await refusal("rtc.turn.test", {
      urls: ["http://127.0.0.1:8080"],
    }, operator)).code, "invalid_input");

    // 3. Before TURN is configured, rtc.network.check reports no relay and keeps policy = "all".
    const beforeCheck = await http("rtc.network.check", { policy: "relay" }, member);
    assert.equal(beforeCheck.media.state, "ready");
    assert.equal(beforeCheck.turn.configured, false);
    assert.equal(beforeCheck.turn.delivered, false);
    assert.equal(beforeCheck.iceTransportPolicy, "all");
    assert.deepEqual(beforeCheck.iceServers, []);

    // 4. Deployment admin configures STUN + blocked UDP TURN + working TCP TURN + TLS 443 TURN via sealed relay profile.
    const urls = [
      `stun:127.0.0.1:${turn.udpPort}`,
      `turn:127.0.0.1:${silentUdp.address().port}?transport=udp`,
      `turn:127.0.0.1:${turn.tcpPort}?transport=tcp`,
    ];
    const saved = await http("rtc.relay.update", {
      versions: initial.versions,
      urls,
      lifetime: 43200,
      secret: TURN_SECRET,
    }, operator);
    assert.equal(saved.secretSet, true);
    assert.equal(saved.managed, true);
    assert.equal(JSON.stringify(saved).includes(TURN_SECRET), false, "shared secret never returned");

    // 5. Admin runs rtc.turn.test over HTTP: verifies UDP-blocked step, working TCP relay, latency, and zero secret leak.
    const tested = await http("rtc.turn.test", {}, operator);
    assert.equal(tested.configured, true);
    assert.equal(tested.secretSet, true);
    assert.equal(tested.summary.total, 3);
    assert.equal(tested.summary.ok, 2);
    assert.equal(tested.summary.failed, 1);
    assert.equal(tested.summary.tcpOk, true);
    assert.equal(tested.summary.udpOk, false);
    const blockedRow = tested.results.find((r: { url: string }) => r.url === urls[1]);
    assert.equal(blockedRow.ok, false);
    assert.equal(blockedRow.step, "answer");
    const tcpRow = tested.results.find((r: { url: string }) => r.url === urls[2]);
    assert.equal(tcpRow.ok, true);
    assert.equal(tcpRow.transport, "tcp");
    assert.ok(tcpRow.latencyMs >= 0);
    assert.equal(JSON.stringify(tested).includes(TURN_SECRET), false, "probe never leaks shared secret");
    assert.deepEqual(turn.released, turn.allocations, "every diagnostic allocation is released immediately");

    // 6. Probing an unconfigured candidate host must NEVER send HMAC credentials derived from the deployment secret.
    const candidateProbe = await http("rtc.turn.test", {
      urls: [`turn:[::1]:${unconfiguredTurn.tcpPort}?transport=tcp`],
    }, operator);
    assert.equal(candidateProbe.results[0].ok, false);
    assert.equal(candidateProbe.results[0].step, "credentials");
    assert.equal(unconfiguredTurn.allocations.length, 0);
    assert.equal(unconfiguredTurn.refused.length, 0, "no deployment-secret credentials sent to unconfigured host");

    // 7. Member and MCP client run rtc.network.check: bounded short-lived per-device HMAC-SHA1 credentials (<= 300s).
    const beforeTs = Math.floor(Date.now() / 1000);
    const netHttp = await http("rtc.network.check", { policy: "relay" }, member);
    assert.equal(netHttp.media.state, "ready");
    assert.equal(netHttp.turn.configured, true);
    assert.equal(netHttp.turn.delivered, true);
    assert.equal(netHttp.turn.hasUdpRelay, true);
    assert.equal(netHttp.turn.hasTcpRelay, true);
    assert.equal(netHttp.turn.credentialTtlSeconds, 300, "diagnostic credential TTL is bounded to 300s");
    assert.equal(netHttp.iceTransportPolicy, "relay");
    assert.equal(netHttp.iceServers.length, 2);
    const relayEntry = netHttp.iceServers[1];
    const [expiryText, deviceId] = relayEntry.username.split(":");
    assert.ok(deviceId.startsWith("check-"), `expected ephemeral check device id, got ${deviceId}`);
    assert.equal(deviceId.includes("ada"), false, "user id never embedded in TURN username");
    assert.ok(Number(expiryText) >= beforeTs + 298 && Number(expiryText) <= beforeTs + 305);
    assert.equal(relayEntry.credential, createHmac("sha1", TURN_SECRET).update(relayEntry.username).digest("base64"));
    assert.equal(JSON.stringify(netHttp).includes(TURN_SECRET), false);

    // MCP parity for rtc.network.check.
    const netMcp = await tool("rtc.network.check", { policy: "relay" }, memberApp.headers);
    assert.equal(netMcp.iceTransportPolicy, "relay");
    assert.equal(netMcp.turn.delivered, true);
    assert.notEqual(netMcp.iceServers[1].username, relayEntry.username, "each network check mints a distinct per-device credential");
    assert.equal(JSON.stringify(netMcp).includes(TURN_SECRET), false);

    // 8. Admin enables workspace.mcpAdministration and invokes rtc.turn.test over MCP.
    const settingList = await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, operator);
    const mcpSetting = settingList.find((s) => s.key === "workspace.mcpAdministration");
    await http("admin.setting.change", {
      key: "workspace.mcpAdministration",
      value: true,
      expectedVersion: mcpSetting?.own?.version ?? 0,
    }, operator);
    const adminApp = await app.app("Olga's admin assistant", operator, "read write administer");
    const mcpTurnTest = await tool("rtc.turn.test", {}, adminApp.headers);
    assert.equal(mcpTurnTest.summary.tcpOk, true);
    assert.equal(JSON.stringify(mcpTurnTest).includes(TURN_SECRET), false);

    // 9. Active call join issues per-endpoint HMAC-SHA1 credentials using the saved relay profile.
    const created = await calls.start(context("ada"), {
      mode: "meeting",
      origin: { type: "turnfixture.room", id: randomUUID() },
      operationId: randomUUID(),
    });
    const joined = await http<JoinAnswer>("rtc.call.join", { call: created.id }, member);
    assert.equal(joined.iceServers?.[1]?.username?.split(":")[1], joined.endpoint);
    assert.equal(
      joined.iceServers?.[1]?.credential,
      createHmac("sha1", TURN_SECRET).update(joined.iceServers![1].username!).digest("base64"),
    );

    // 10. Turning Calls off for the organization refuses rtc.network.check with not_enabled.
    await http("workspace.module.turn", { module: "rtc", on: false }, operator);
    assert.equal((await refusal("rtc.network.check", {}, member)).code, "not_enabled");
    await http("workspace.module.turn", { module: "rtc", on: true }, operator);
  });
}
