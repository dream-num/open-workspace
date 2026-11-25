import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Recording held to the organization's region (R8 for recording; docs/requirements-rtc-meet.md: RAT-28, RTC-050,
 * RTC-061; G9). The recorder processes a call's tracks and keeps their segments in the region
 * `recording.recorderRegion` declares, and the recording is kept in this deployment's store: a host's start is
 * refused, with the reason, where the organization's residency policy allows neither, and the refusal is in the audit
 * log, over HTTP and MCP, on both databases. The media service and the recorder are the stand-ins of
 * recording-drive.test.ts. The store's check asked again in the recording queue is not shown here: it refuses only
 * an organization that lives in another region than this deployment, which only a completed move makes.
 */

const recorderScript = fileURLToPath(new URL("../../../tests/support/recorder.ts", import.meta.url));

async function recorderStandIn(t: TestContext, secret: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript], {
    env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => new Promise<void>((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /listens on port (\d+)/.exec(chunk.toString()); if (found) resolve(`http://127.0.0.1:${found[1]}`); });
    child.once("exit", (code) => reject(new Error(`The recorder stand-in stopped with ${code}.`)));
  });
}

async function eventually<T>(read: () => Promise<T>, holds: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) return value;
    assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
    await wait(50);
  }
}

async function serve(t: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string>) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const mediaSecret = randomBytes(32).toString("hex"), recorderSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret);
  const recorder = await recorderStandIn(t, recorderSecret);
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-recording-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,region,rtc,recording,meet",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: mediaSecret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RECORDING_URL: recorder, WORKSPACE_RECORDING_SECRET: recorderSecret, WORKSPACE_RECORDING_ALLOWED: "true",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_REGION_ID: "eu-central", WORKSPACE_REGION_PROCESS_REGIONS: "eu-west", WORKSPACE_REGION_STORE_REGIONS: "eu-west", WORKSPACE_RTC_MEDIA_REGION: "eu-west",
    ...variables, ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const ada = await app.person("ada", "owner");
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await app.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  /** A meeting's call that ada is in with her microphone, its media placed in eu-west. */
  async function hold() {
    const { call } = await ok("meet.session.create", {}, ada);
    const joined = await ok("rtc.call.join", { call: call.id }, ada);
    assert.equal(joined.media.state, "ready", JSON.stringify(joined.media));
    const client = await signalingClient(t, port, ada, { callId: call.id, endpointId: joined.endpoint, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant });
    const transports = await client.transports(device(opus, vp8));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });
    return call.id as string;
  }
  const setting = async (key: string, value: unknown) => {
    const own = ((await ok("admin.setting.list", { scope: "organization" }, ada)) as { key: string; own?: { version: number } }[]).find((entry) => entry.key === key)?.own;
    return app.capability("admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 }, ada);
  };
  const audited = async () => (await ok("admin.audit.list", { capability: "region.residency.check" }, ada)) as { outcome: string; operation?: { service?: string; residency?: { action: string; region?: string } } }[];
  return { app, ada, ok, hold, setting, audited };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a recording is made where the organization's policy allows the recorder's region, and refused with the reason once it does not (RAT-28)`, async (t) => {
    const { app, ada, ok, hold, setting, audited } = await serve(t, engine, { WORKSPACE_RECORDING_REGION: "eu-west" });
    const call = await hold();
    // eu-west is allowed for processing and storing: the host records.
    assert.deepEqual((await ok("recording.call.get", { call }, ada)).start, { allowed: true });
    const started = await ok("recording.recording.start", { call }, ada);
    assert.ok(started.recording?.id);
    await wait(200);
    await ok("recording.recording.stop", { call }, ada);

    // The organization keeps its data in its own region: the recorder in eu-west may not have it any more.
    assert.equal((await setting("region.processRegions", [])).status, 200);
    const told = (await ok("recording.call.get", { call }, ada)).start;
    assert.equal(told.allowed, false);
    assert.match(told.reason, /^Recording is refused: .*may not be processed in region eu-west/);
    const before = (await audited()).length;
    const refused = await app.capability("recording.recording.start", { call }, ada);
    assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"]);
    assert.match(refused.body.message, /^Recording is refused: .*eu-west/);
    const mcp = (await app.mcp("tools/call", { name: "recording_recording_start", arguments: { call } }, ada)).body.result;
    assert.equal(mcp.isError, true);
    assert.match(mcp.content[0].text, /Recording is refused/);
    // Only the start asked the check that records; what the page was shown recorded nothing.
    const after = await audited();
    assert.equal(after.length, before + 2, JSON.stringify(after));
    assert.ok(after.some((entry) => entry.operation?.service === "recording" && entry.operation.residency?.action === "process" && entry.operation.residency.region === "eu-west"), JSON.stringify(after));
    // Nothing new was recorded: the call's one recording is the first.
    assert.equal((await ok("recording.recording.list", { call }, ada)).recordings.length, 1);
  });
}

test("sqlite: a recorder whose region nobody declared does not meet a policy that limits, and the operations view shows it (RAT-28)", async (t) => {
  const { app, ada, ok, hold } = await serve(t, "sqlite", {});
  const call = await hold();
  const told = (await ok("recording.call.get", { call }, ada)).start;
  assert.equal(told.allowed, false);
  assert.match(told.reason, /WORKSPACE_RECORDING_REGION/);
  const refused = await app.capability("recording.recording.start", { call }, ada);
  assert.deepEqual([refused.status, refused.body.code], [503, "not_configured"]);
  assert.match(refused.body.message, /WORKSPACE_RECORDING_REGION/);
  // The operations view sees the recorder as a place the organization's data is computed and kept in.
  await app.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await app.person("olga", "admin");
  await app.database.accounts.claimAdministrator("olga@example.com", "olga");
  const providers = (await ok("region.operations.get", {}, olga)).providers as { id: string; region?: string; stores: boolean; processes: boolean; allowed: boolean }[];
  assert.deepEqual(providers.filter((entry) => entry.id === "recording.recorder").map(({ region, stores, processes, allowed }) => ({ region, stores, processes, allowed })),
    [{ region: undefined, stores: true, processes: true, allowed: false }]);
});
