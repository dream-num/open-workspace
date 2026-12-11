import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { RecordingView, Transcript } from "@open-workspace/core/call-artifacts";
import type { MeetAssistantReply, MeetMediaOverview, MeetUserPreferences } from "@open-workspace/core/call-management";
import { toolName } from "@open-workspace/core/capability";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { Instant } from "@open-workspace/core/localization";
import { createTimeService } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TIME } from "@open-workspace/server-core/time";
import { configureMinutes } from "./minutes.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP27: Meet media and meeting management (Issue #1128; resumes R3 & R4) across SQLite & PostgreSQL,
 * verified over HTTP, MCP and CLI against stand-ins:
 *
 * 1. 24-hour meetings with injectable TIME clock (`rtc.maxCallDurationMinutes` default 1440, clean end at limit).
 * 2. Protected meeting admission, waiting room, external guest invites honoring `organization.trustedDomainsOnly`
 *    and `meet.guests`, host delegation (`meet.host.delegate` co-host / demote / transfer), raised-hand queue,
 *    and device/media enhancement preferences (`meet.preferences.get` / `meet.preferences.update`).
 * 3. Shared-screen recording quality (`screen_hd`), per-meeting automatic capture (`autoCapture`), filing
 *    meeting transcripts in Drive (`transcription.transcript.file`), programmatic meeting media access
 *    (`meet.media.get`, `meet.media.recording.get`, `meet.media.transcript.get` with audit + `meet.mediaApiAccess`),
 *    and grounded in-call AI assistance (`meet.assistant.ask` with audience/caller file safety).
 */

const recorderScript = fileURLToPath(new URL("../../../tests/support/recorder.ts", import.meta.url));
const cliScript = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
const execFileAsync = promisify(execFile);

let modelStub: { port: number; url: string; key: string; close(): Promise<void> };
let sharedPg: Awaited<ReturnType<typeof startTestPostgres>> | undefined;

before(async () => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  modelStub = await startModelStub();
});

after(async () => {
  await sharedPg?.stop();
  await modelStub?.close();
});

async function postgresUrl() {
  sharedPg ??= await startTestPostgres();
  return sharedPg.database();
}

async function recorderStandIn(t: TestContext, secret: string, sample = true) {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript, ...(sample ? ["--opus-sample"] : [])],
    { env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill();
  }));
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const found = /listens on port (\d+)/.exec(chunk.toString());
      if (found) resolve(`http://127.0.0.1:${found[1]}`);
    });
    child.once("exit", (code) => reject(new Error(`Recorder stand-in exited with ${code}.`)));
  });
  return {
    url,
    async sessions() {
      return await (await fetch(`${url}/test/sessions`, { method: "POST" })).json() as {
        recordingId: string;
        quality?: string;
        state: string;
      }[];
    },
  };
}

async function eventually<T>(read: () => Promise<T>, holds: (value: T) => boolean, what: string, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) return value;
    assert.ok(Date.now() < end, `Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await wait(50);
  }
}

async function runCliCall(serverUrl: string, dataDir: string, client: { client: string; tokens: { access_token: string; refresh_token?: string } }, capabilityId: string, input: object) {
  const xdg = join(dataDir, `cli-${randomUUID()}`);
  await mkdir(join(xdg, "open-workspace"), { recursive: true });
  await writeFile(join(xdg, "open-workspace", "cli.json"), JSON.stringify({
    server: serverUrl,
    clientId: client.client,
    accessToken: client.tokens.access_token,
    refreshToken: client.tokens.refresh_token,
    expiresAt: Date.now() + 300_000,
    scope: "read write",
  }), { mode: 0o600 });
  const result = await execFileAsync(
    process.execPath,
    ["--no-warnings", "--experimental-strip-types", cliScript, "call", capabilityId, JSON.stringify(input)],
    { env: { ...process.env, XDG_CONFIG_HOME: xdg, WORKSPACE_SERVER: serverUrl } },
  );
  return JSON.parse(result.stdout);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP27 — 24-hour meetings with injectable clock and admin duration policy`, async (t) => {
    const databaseUrl = engine === "postgres" ? await postgresUrl() : undefined;

    let currentMs = Date.UTC(2026, 11, 10, 9, 0, 0);
    const clock = { now: () => new Date(currentMs).toISOString() as Instant };
    const observed: EventEnvelope[] = [];
    const clockFixture: ServerModule = {
      manifest: { id: "bp27clockfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS], provides: [TIME] },
      start(_ctx, services) {
        services.provide(TIME, createTimeService({ clock }));
        const stop = services.get(EVENTS).listen((ev) => { observed.push(ev); });
        return { close() { stop(); } };
      },
    };

    const app = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-for-bp27-duration-test",
      WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,bp27clockfixture",
      ...(databaseUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl } : {}),
    }, [...installed, clockFixture]);

    const ada = await app.person("ada", "owner");
    const bob = await app.person("bob", "member");
    await app.database.accounts.addAdministrator("ada@example.com", Date.now());
    await app.database.accounts.claimAdministrator("ada@example.com", "ada");

    const ok = async (id: string, input: object, who: Headers) => {
      const res = await app.capability(id, input, who);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body;
    };

    // Start a meeting at T = 0; default max duration is 1440 minutes (24 hours).
    const { meeting } = await ok("meet.meeting.create", { title: "24h Marathon", access: "trusted" }, ada);
    const joinedAda = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada)).join as JoinAnswer;
    const callId = joinedAda.call.id;
    assert.equal(joinedAda.call.state, "active");
    assert.equal(joinedAda.call.maxDurationMinutes, 1440);

    // Advance 23h59m: call is still active and Bob can still join.
    currentMs += 1439 * 60_000;
    const beforeLimit = (await ok("rtc.call.get", { call: callId }, ada)).call;
    assert.equal(beforeLimit.state, "active");
    const joinedBob = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, bob)).join as JoinAnswer;
    assert.equal(joinedBob.admission.outcome, "admit");

    // Advance past 24h00m (to 24h01m): call ends cleanly with reason max_duration and refuses new joins.
    currentMs += 2 * 60_000;
    const afterLimit = (await ok("rtc.call.get", { call: callId }, ada)).call;
    assert.equal(afterLimit.state, "ended");
    assert.equal(afterLimit.endedAt, currentMs);
    await eventually(async () => observed, (events) => events.some((e) => e.type === "rtc.call.ended" && (e.data as { call?: string; reason?: string }).call === callId && (e.data as { reason?: string }).reason === "max_duration"), "rtc.call.ended max_duration");
    const lateJoin = await app.capability("rtc.call.join", { call: callId }, bob);
    assert.equal(lateJoin.status, 409);

    // Admin narrows rtc.maxCallDurationMinutes to 60 minutes; new call ends after 60 minutes.
    await ok("admin.setting.change", { key: "rtc.maxCallDurationMinutes", value: 60, expectedVersion: 0 }, ada);
    const second = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada)).join as JoinAnswer;
    assert.equal(second.call.maxDurationMinutes, 60);
    currentMs += 61 * 60_000;
    const endedShort = (await ok("rtc.call.get", { call: second.call.id }, ada)).call;
    assert.equal(endedShort.state, "ended");
  });

  test(`${engine}: BP27 — protected admission, waiting room, external invites, host delegation, hands & device preferences`, async (t) => {
    const databaseUrl = engine === "postgres" ? await postgresUrl() : undefined;

    const observed: EventEnvelope[] = [];
    const observer: ServerModule = {
      manifest: { id: "bp27mgmtobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS] },
      start(_ctx, services) {
        const stop = services.get(EVENTS).listen((ev) => { observed.push(ev); });
        return { close() { stop(); } };
      },
    };

    const app = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-for-bp27-mgmt-test",
      WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,bp27mgmtobserver",
      ...(databaseUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl } : {}),
    }, [...installed, observer]);

    await app.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.app.server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${port}`;

    const ada = await app.person("ada", "owner");
    const bob = await app.person("bob", "member");
    const carol = await app.person("carol", "member");
    const trustedGuest = await app.person("partner", "guest", "default");
    await app.database.accounts.putUser({ id: "partner", name: "Partner Guest", email: "partner@partner.example" }, Date.now(), true);
    const untrustedGuest = await app.person("stranger", "guest", "default");
    await app.database.accounts.putUser({ id: "stranger", name: "Stranger Guest", email: "stranger@untrusted.example" }, Date.now(), true);
    await app.organization("other-org", "Other Org");
    const otherOrgUser = await app.person("outsider-org", "owner", "other-org");

    await app.database.accounts.addAdministrator("ada@example.com", Date.now());
    await app.database.accounts.claimAdministrator("ada@example.com", "ada");

    const ok = async (id: string, input: object, who: Headers) => {
      const res = await app.capability(id, input, who);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const mcp = async (id: string, input: object, who: Headers) => {
      const res = await app.mcp("tools/call", { name: toolName(id), arguments: input }, who);
      assert.equal(res.status, 200, `MCP ${id}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.result.isError, undefined, `MCP ${id} error: ${JSON.stringify(res.body)}`);
      return JSON.parse(res.body.result.content[0].text);
    };

    // Enable trustedDomainsOnly and add partner.example as a trusted domain.
    await ok("admin.setting.change", { key: "organization.trustedDomainsOnly", value: true, expectedVersion: 0 }, ada);
    await ok("organization.trusteddomain.add", { domain: "partner.example" }, ada);

    // Create a restricted meeting with guests allowed.
    const { meeting } = await ok("meet.meeting.create", { title: "Board Review", access: "restricted", guests: true }, ada);

    // Cross-organization isolation: other-org user cannot see or join this meeting.
    assert.equal((await app.capability("meet.session.join", { code: meeting.code, clientKind: "page" }, otherOrgUser)).status, 404);

    // External invite honors organization.trustedDomainsOnly: untrusted domain refused, trusted domain succeeds!
    const badInvite = await app.capability("meet.external.invite", { meeting: meeting.id, email: "stranger@untrusted.example" }, ada);
    assert.equal(badInvite.status, 403);
    const invited = await ok("meet.external.invite", { meeting: meeting.id, email: "partner@partner.example", name: "Partner Guest" }, ada);
    assert.equal(invited.invite.email, "partner@partner.example");
    assert.equal(invited.meeting.externalInvitees.length, 1);
    await eventually(async () => observed, (evs) => evs.some((e) => e.type === "meet.external.invited"), "meet.external.invited");

    // Host Ada joins; Bob (uninvited member) enters waiting room; untrusted guest is denied; invited trusted guest is admitted!
    const adaJoin = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada)).join as JoinAnswer;
    const callId = adaJoin.call.id;
    const bobJoin = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, bob)).join as JoinAnswer;
    assert.equal(bobJoin.admission.outcome, "wait");
    assert.equal((await app.capability("meet.message.list", { call: callId }, bob)).status, 404);
    // Unadmitted waiting-room participants cannot query meeting media via meet.media.get.
    assert.equal((await app.capability("meet.media.get", { call: callId }, bob)).status, 404);
    assert.equal((await app.capability("meet.media.get", { meeting: meeting.id }, bob)).status, 404);

    const untrustedJoin = await app.capability("meet.session.join", { code: meeting.code, clientKind: "page" }, untrustedGuest);
    assert.equal(untrustedJoin.status, 403);

    const trustedJoin = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, trustedGuest)).join as JoinAnswer;
    assert.equal(trustedJoin.admission.outcome, "admit");

    // Host admits Bob from the waiting room; Carol knocks and waits.
    await ok("rtc.participant.admit", { call: callId, participant: bobJoin.participant, admit: true }, ada);
    const carolJoin = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, carol)).join as JoinAnswer;
    assert.equal(carolJoin.admission.outcome, "wait");

    // Bob is not yet a co-host so cannot lock the call or admit Carol.
    assert.equal((await app.capability("rtc.call.update", { call: callId, locked: true }, bob)).status, 403);
    assert.equal((await app.capability("rtc.participant.admit", { call: callId, participant: carolJoin.participant, admit: true }, bob)).status, 403);

    // Host promotes Bob to co-host over MCP; guest promotion is refused!
    assert.equal((await app.capability("meet.host.delegate", { meeting: meeting.id, user: "partner", role: "cohost" }, ada)).status, 403);
    const promoted = await mcp("meet.host.delegate", { call: callId, user: "bob", role: "cohost" }, ada);
    assert.equal(promoted.role, "cohost");
    assert.ok(promoted.meeting.cohosts.includes("bob"));
    await eventually(async () => observed, (evs) => evs.some((e) => e.type === "meet.host.delegated" && (e.data as { role?: string }).role === "cohost"), "meet.host.delegated");

    // Delegated co-host Bob can now admit Carol and lock/unlock the call immediately!
    await ok("rtc.participant.admit", { call: callId, participant: carolJoin.participant, admit: true }, bob);
    await ok("rtc.call.update", { call: callId, locked: true }, bob);
    await ok("rtc.call.update", { call: callId, locked: false }, bob);

    // Raised-hand queue order & host lower-one / lower-all.
    await ok("rtc.participant.hand", { call: callId, raised: true }, bob);
    await wait(15);
    await ok("rtc.participant.hand", { call: callId, raised: true }, carol);
    const callState = await ok("rtc.call.get", { call: callId }, ada);
    const raised = (callState.participants as { user: { id: string }; hand?: number; handRevision?: number }[])
      .filter((p) => p.hand !== undefined)
      .sort((a, b) => a.hand! - b.hand!);
    assert.deepEqual(raised.map((p) => p.user.id), ["bob", "carol"]);
    await ok("rtc.hand.lower", { call: callId, hands: [{ user: "bob", revision: raised[0].handRevision! }] }, ada);
    const afterOne = await ok("rtc.call.get", { call: callId }, ada);
    const stillRaised = (afterOne.participants as { user: { id: string }; hand?: number; handRevision?: number }[]).filter((p) => p.hand !== undefined);
    assert.equal(stillRaised.length, 1);
    await ok("rtc.hand.lower", { call: callId, hands: [{ user: "carol", revision: stillRaised[0].handRevision! }] }, bob);
    const afterAll = await ok("rtc.call.get", { call: callId }, ada);
    assert.equal((afterAll.participants as { hand?: number }[]).filter((p) => p.hand !== undefined).length, 0);

    // Primary host transfer: Ada transfers primary host to Bob (Ada becomes co-host).
    assert.equal((await app.capability("meet.host.delegate", { meeting: meeting.id, user: "carol", role: "host" }, bob)).status, 403);
    // Non-host probing a nonexistent user receives 403 (not 404) so host delegation is never a membership oracle.
    assert.equal((await app.capability("meet.host.delegate", { meeting: meeting.id, user: "nonexistent-member", role: "cohost" }, bob)).status, 403);
    const transferred = await ok("meet.host.delegate", { meeting: meeting.id, user: "bob", role: "host" }, ada);
    assert.equal(transferred.role, "host");
    assert.equal(transferred.meeting.host.id, "bob");
    assert.ok(transferred.meeting.cohosts.includes("ada"));

    // New primary host Bob demotes Ada back to participant over CLI!
    const bobCli = await app.app("Bob CLI", bob);
    const demoted = await runCliCall(serverUrl, app.data, bobCli, "meet.host.delegate", { meeting: meeting.id, user: "ada", role: "participant" });
    assert.equal(demoted.role, "participant");
    assert.equal(demoted.meeting.cohosts.includes("ada"), false);

    // Revoke external invite and re-invite: re-inviting returns the persisted row's id cleanly on SQLite & Postgres.
    const revoked = await ok("meet.external.revoke", { meeting: meeting.id, email: "partner@partner.example" }, bob);
    assert.equal(revoked.revoked, true);
    assert.equal((revoked.meeting.externalInvitees ?? []).length, 0);
    const reinvited = await ok("meet.external.invite", { meeting: meeting.id, email: "partner@partner.example", name: "Partner Guest Again" }, bob);
    const reloadedMeeting = (await ok("meet.meeting.get", { meeting: meeting.id }, bob)).meeting;
    assert.equal(reloadedMeeting.externalInvitees[0].id, reinvited.invite.id);
    await ok("meet.external.revoke", { meeting: meeting.id, email: "partner@partner.example" }, bob);

    // Device & enhancement preferences (noise suppression, studio sound, appearance, lighting, recording quality) over HTTP & MCP.
    const initialPrefs = (await ok("meet.preferences.get", {}, ada)).preferences as MeetUserPreferences;
    assert.equal(initialPrefs.noiseSuppression, true);
    assert.equal(initialPrefs.studioSound, false);
    assert.equal(initialPrefs.appearanceTouchUp, "off");
    assert.equal(initialPrefs.lightingAdjustment, false);
    assert.equal(initialPrefs.recordingQuality, "standard");

    const updatedPrefs = (await mcp("meet.preferences.update", {
      noiseSuppression: true,
      studioSound: true,
      appearanceTouchUp: "smooth",
      lightingAdjustment: true,
      recordingQuality: "screen_hd",
    }, ada)).preferences as MeetUserPreferences;
    assert.equal(updatedPrefs.studioSound, true);
    assert.equal(updatedPrefs.appearanceTouchUp, "smooth");
    assert.equal(updatedPrefs.lightingAdjustment, true);
    assert.equal(updatedPrefs.recordingQuality, "screen_hd");
    const rereadPrefs = (await ok("meet.preferences.get", {}, ada)).preferences as MeetUserPreferences;
    assert.deepEqual(rereadPrefs, updatedPrefs);
    await eventually(async () => observed, (evs) => evs.some((e) => e.type === "meet.preferences.updated"), "meet.preferences.updated");
  });

  test(`${engine}: BP27 — shared-screen recording quality, auto-capture, Drive transcript filing, audited media API (HTTP/MCP/CLI) & grounded in-call AI assistant`, async (t) => {
    const databaseUrl = engine === "postgres" ? await postgresUrl() : undefined;

    const mediaSecret = randomBytes(32).toString("hex");
    const recorderSecret = randomBytes(32).toString("hex");
    const media = await mediaStandIn(t, mediaSecret);
    const recorder = await recorderStandIn(t, recorderSecret, true);

    const observed: EventEnvelope[] = [];
    const observer: ServerModule = {
      manifest: { id: "bp27mediaobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS] },
      start(_ctx, services) {
        const stop = services.get(EVENTS).listen((ev) => { observed.push(ev); });
        return { close() { stop(); } };
      },
    };

    const app = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-for-bp27-media-test",
      WORKSPACE_RTC_MEDIA_URL: media.url,
      WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
      WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
      WORKSPACE_RECORDING_URL: recorder.url,
      WORKSPACE_RECORDING_SECRET: recorderSecret,
      WORKSPACE_RECORDING_ALLOWED: "true",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(databaseUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl } : {}),
    }, [...installed, observer]);

    await app.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.app.server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${port}`;

    const ada = await app.person("ada", "owner");
    const bob = await app.person("bob", "member");
    const outsider = await app.person("outsider", "member");
    await app.database.accounts.addAdministrator("ada@example.com", Date.now());
    await app.database.accounts.claimAdministrator("ada@example.com", "ada");

    const ok = async (id: string, input: object, who: Headers) => {
      const res = await app.capability(id, input, who);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const mcp = async (id: string, input: object, who: Headers) => {
      const res = await app.mcp("tools/call", { name: toolName(id), arguments: input }, who);
      assert.equal(res.status, 200, `MCP ${id}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.result.isError, undefined, `MCP ${id} error: ${JSON.stringify(res.body)}`);
      return JSON.parse(res.body.result.content[0].text);
    };

    // Configure speech + chat models for transcription and automatic meeting notes.
    await configureMinutes((id, input) => app.capability(id, input, ada), modelStub);
    const control = (path: string, body: object) => fetch(`http://127.0.0.1:${modelStub.port}/stub/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await control("reset", {});
    const spokenLine = "We finalized the Q4 rollout budget at 420k and Bob will ship the screen-sharing guide by Friday.";
    await control("script", {
      model: "whisper-1",
      responses: [{
        transcript: {
          task: "transcribe",
          text: spokenLine,
          language: "en",
          duration: 0.12,
          segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text: spokenLine, tokens: [1], temperature: 0, avg_logprob: -0.2, compression_ratio: 1, no_speech_prob: 0 }],
        },
      }],
    });

    // Create a shared Drive doc (readable by Ada & Bob) and a private Drive doc (Ada only) for assistant grounding safety.
    const sharedDoc = await ok("office.document.create", { kind: "doc", name: "Q4 Rollout Brief" }, ada);
    await ok("office.doc.write", { id: sharedDoc.id, text: "Q4 rollout target date is November 15 with shared-screen HD recording." }, ada);
    await app.database.access.putGrant("default", {
      type: "drive.file",
      resource: sharedDoc.id,
      subject: { kind: "user", id: "bob" },
      role: "viewer",
      grantedBy: "ada",
      grantedAt: Date.now(),
    });
    const secretDoc = await ok("office.document.create", { kind: "doc", name: "Executive Compensation Secret" }, ada);
    await ok("office.doc.write", { id: secretDoc.id, text: "CONFIDENTIAL-TOKEN-9941: Private compensation plan." }, ada);

    // Create scheduled meeting with per-meeting automatic capture (recording + transcript + notes at screen_hd quality).
    const now = Date.now();
    const { meeting } = await ok("meet.meeting.create", {
      title: "Q4 Launch Sync",
      access: "trusted",
      start: now - 60_000,
      end: now + 3_600_000,
      invitees: ["bob"],
      autoCapture: { recording: true, transcript: true, notes: true, quality: "screen_hd" },
    }, ada);
    assert.deepEqual(meeting.autoCapture, { recording: true, transcript: true, notes: true, quality: "screen_hd" });

    // Host joins with microphone; automatic capture starts recording at screen_hd quality without manual start!
    const adaJoin = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada)).join as JoinAnswer;
    const callId = adaJoin.call.id;
    const client = await signalingClient(t, port, ada, { callId, endpointId: adaJoin.endpoint!, mediaEpoch: adaJoin.call.mediaEpoch });
    await client.ok("session.open", { grant: adaJoin.grant! });
    const transports = await client.transports(device(opus, vp8));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });
    await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, bob);

    const status = await eventually(
      () => ok("recording.call.get", { call: callId }, ada),
      (s) => s.recording?.state === "recording",
      "auto-capture recording started",
    );
    const recordingId = status.recording.id as string;
    assert.equal(status.recording.quality, "screen_hd");
    const recorderSessions = await recorder.sessions();
    const openSession = recorderSessions.find((s) => s.recordingId === recordingId);
    assert.equal(openSession?.quality, "screen_hd");
    // Script gpt-4.1 with the real recording track's segmentId so cited automatic minutes validate cleanly!
    const liveRec = await eventually(
      () => ok("recording.recording.get", { recording: recordingId }, ada) as Promise<RecordingView>,
      (r) => r.tracks.some((tr) => tr.kind === "audio"),
      "recording audio track registered",
    );
    const audioTrackId = liveRec.tracks.find((tr) => tr.kind === "audio")!.id;
    const segId = `${audioTrackId}:0`;
    await control("script", {
      model: "gpt-4.1",
      responses: [{
        text: JSON.stringify({
          items: [
            { kind: "topic", text: "Finalize Q4 rollout budget at 420k", segments: [segId], due: null, owner: null },
            { kind: "action", text: "Bob ships the screen-sharing guide", segments: [segId], due: null, owner: null },
          ],
        }),
      }],
    });

    // In-call discussion + agenda decisions/actions + open question for in-call AI Assistant.
    await ok("meet.message.post", { call: callId, text: "Let's confirm the Q4 rollout target date and assign documentation." }, ada);
    await ok("meet.agenda.update", {
      call: callId,
      goal: "Finalize Q4 rollout",
      items: [{ title: "Rollout readiness", minutes: 15 }],
    }, ada);
    const agenda = await ok("meet.agenda.get", { call: callId }, ada);
    const itemId = agenda.agenda.items[0].id as string;
    await ok("meet.agenda.decide", { call: callId, itemId, kind: "decision", text: "Ship Q4 rollout on November 15", confirmed: true }, ada);
    await ok("meet.agenda.decide", { call: callId, itemId, kind: "action", text: "Bob publishes shared-screen recording docs", owner: "bob", confirmed: true }, ada);
    await ok("meet.openquestion.add", { call: callId, question: "Do we need extra EU capacity?" }, bob);

    // Bob asks the in-call AI Assistant (summary, actions, questions, catchup, and ask) passing both sharedDoc and secretDoc:
    // sharedDoc is cited; secretDoc is NEVER leaked to Bob!
    const askReply = (await mcp("meet.assistant.ask", {
      call: callId,
      mode: "ask",
      question: "What is the rollout target date and confidential plan?",
      private: true,
      files: [sharedDoc.id, secretDoc.id],
    }, bob)).reply as MeetAssistantReply;
    assert.equal(askReply.visibility, "private");
    assert.match(askReply.answer, /November 15|rollout/i);
    assert.doesNotMatch(askReply.answer, /CONFIDENTIAL-TOKEN-9941/);
    assert.ok(askReply.citations.every((c) => !c.excerpt.includes("CONFIDENTIAL-TOKEN-9941")));

    const summaryReply = (await ok("meet.assistant.ask", { call: callId, mode: "summary" }, bob)).reply as MeetAssistantReply;
    assert.equal(summaryReply.mode, "summary");
    assert.match(summaryReply.answer, /November 15|Q4 rollout/i);

    const actionsReply = (await ok("meet.assistant.ask", { call: callId, mode: "actions" }, bob)).reply as MeetAssistantReply;
    assert.match(actionsReply.answer, /Bob publishes shared-screen recording docs/i);

    const questionsReply = (await ok("meet.assistant.ask", { call: callId, mode: "questions" }, bob)).reply as MeetAssistantReply;
    assert.match(questionsReply.answer, /EU capacity/i);

    const catchupReply = (await ok("meet.assistant.ask", { call: callId, mode: "catchup" }, bob)).reply as MeetAssistantReply;
    assert.equal(catchupReply.mode, "catchup");
    assert.ok(catchupReply.answer.length > 0);

    // Stop recording and end call; wait for Drive filing, auto-transcript + Drive transcript filing, and auto-notes!
    await wait(250);
    await ok("recording.recording.stop", { call: callId }, ada);
    await ok("rtc.call.end", { call: callId }, ada);

    const filedRecording = await eventually(
      () => ok("recording.recording.get", { recording: recordingId }, ada) as Promise<RecordingView>,
      (r) => !!r.drive && (r.state === "ready" || r.state === "partial"),
      "recording filed in Drive",
    );
    assert.equal(filedRecording.quality, "screen_hd");

    // Auto-capture transcript completes AND auto-files to Drive!
    const foundTranscript = await eventually(
      () => ok("transcription.transcript.find", { recording: recordingId, sourceRevision: filedRecording.revision }, ada) as Promise<{ transcript?: string }>,
      (r) => typeof r.transcript === "string",
      "auto-capture transcript created",
    );
    const transcriptId = foundTranscript.transcript!;
    const readyTranscript = await eventually(
      () => ok("transcription.transcript.get", { transcript: transcriptId }, ada) as Promise<Transcript>,
      (tr) => tr.state === "ready" && !!tr.driveFile,
      "transcript ready and filed in Drive",
    );
    assert.ok(readyTranscript.driveFile?.file);
    assert.match(readyTranscript.driveFile!.name, /Transcript/i);

    // Explicit transcription.transcript.file over MCP is idempotent and returns the same Drive file!
    const refilled = await mcp("transcription.transcript.file", { transcript: transcriptId }, ada);
    assert.equal(refilled.file, readyTranscript.driveFile!.file);
    await eventually(async () => observed, (evs) => evs.some((e) => e.type === "transcription.transcript.filed"), "transcription.transcript.filed");

    // Filing grants no access to invitees. Sharing explicitly grants Bob a copy he can read.
    const adaDoc = await ok("office.doc.read", { id: readyTranscript.driveFile!.file }, ada);
    assert.match(JSON.stringify(adaDoc), /420k|screen-sharing guide/i);
    assert.notEqual((await app.capability("office.doc.read", { id: readyTranscript.driveFile!.file }, bob)).status, 200);
    await ok("transcription.transcript.file", { transcript: transcriptId, shareWithInvitees: true }, ada);
    const bobDoc = await ok("office.doc.read", { id: readyTranscript.driveFile!.file }, bob);
    assert.match(JSON.stringify(bobDoc), /420k|screen-sharing guide/i);
    assert.notEqual((await app.capability("office.doc.read", { id: readyTranscript.driveFile!.file }, outsider)).status, 200);

    // Auto-capture notes generate automatically!
    const foundSummary = await eventually(
      () => ok("minutes.summary.find", { transcript: transcriptId }, ada) as Promise<{ summary?: string }>,
      (s) => typeof s.summary === "string",
      "auto-capture minutes created",
    );
    const readySummary = await eventually(
      () => ok("minutes.summary.get", { summary: foundSummary.summary! }, ada),
      (s) => s.state === "ready",
      "auto-capture minutes ready",
    );
    assert.ok(readySummary.structuredResult.length >= 1);

    // Regression: Drive filing never corrupts transcript revision history — editing, re-filing, and reopening originalRevision works cleanly.
    const originalRevision = readyTranscript.revision;
    const editedTranscript = (await ok("transcription.transcript.edit", {
      transcript: transcriptId,
      expectedRevision: originalRevision,
      segmentId: readyTranscript.segments[0].segmentId,
      text: "We finalized the Q4 rollout budget at 425k and Bob will ship the screen-sharing guide by Friday.",
    }, ada)) as Transcript;
    assert.equal(editedTranscript.revision, originalRevision + 1);
    const refiledAfterEdit = await ok("transcription.transcript.file", { transcript: transcriptId }, ada);
    assert.equal(refiledAfterEdit.file, readyTranscript.driveFile!.file);
    const reopenedOriginal = (await ok("transcription.transcript.get", { transcript: transcriptId, revision: originalRevision }, ada)) as Transcript;
    assert.equal(reopenedOriginal.revision, originalRevision);
    assert.match(reopenedOriginal.segments[0].text, /420k/);
    const latestAfterRefile = (await ok("transcription.transcript.get", { transcript: transcriptId }, ada)) as Transcript;
    assert.equal(latestAfterRefile.revision, originalRevision + 1);
    assert.match(latestAfterRefile.segments[0].text, /425k/);
    const updatedDriveFile = await ok("drive.file.read", { id: readyTranscript.driveFile!.file }, ada);
    assert.match(JSON.stringify(updatedDriveFile), /425k/);

    // Programmatic access to meeting media (`meet.media.get`, `meet.media.recording.get`, `meet.media.transcript.get`) over HTTP, MCP, and CLI!
    const overviewHttp = (await ok("meet.media.get", { meeting: meeting.id }, ada)) as MeetMediaOverview;
    assert.equal(overviewHttp.recordings.length, 1);
    assert.equal(overviewHttp.recordings[0].quality, "screen_hd");
    assert.equal(overviewHttp.transcripts.length, 1);
    assert.equal(overviewHttp.transcripts[0].driveFile?.file, readyTranscript.driveFile!.file);

    const mediaRecMcp = await mcp("meet.media.recording.get", { recording: recordingId }, bob);
    assert.equal(mediaRecMcp.recording.id, recordingId);
    assert.equal(mediaRecMcp.recording.quality, "screen_hd");

    // Organizer's private transcript is refused to Bob until explicitly shared, and readable by Ada over MCP!
    assert.notEqual((await app.capability("meet.media.transcript.get", { transcript: transcriptId }, bob)).status, 200);
    const mediaTrMcp = await mcp("meet.media.transcript.get", { transcript: transcriptId }, ada);
    assert.equal(mediaTrMcp.transcript.id, transcriptId);
    assert.equal(mediaTrMcp.transcript.driveFile.file, readyTranscript.driveFile!.file);

    const adaCli = await app.app("Ada Media CLI", ada);
    const overviewCli = await runCliCall(serverUrl, app.data, adaCli, "meet.media.get", { meeting: meeting.id }) as MeetMediaOverview;
    assert.equal(overviewCli.recordings[0].id, recordingId);
    assert.equal(overviewCli.transcripts[0].id, transcriptId);

    // Unauthorized outsider is refused media access!
    assert.notEqual((await app.capability("meet.media.recording.get", { recording: recordingId }, outsider)).status, 200);
    assert.notEqual((await app.capability("meet.media.transcript.get", { transcript: transcriptId }, outsider)).status, 200);

    // Every programmatic media access is recorded in the workspace audit trail!
    const auditRows = await app.database.work.audit.list({ workspace: "default", limit: 100 });
    const auditedCapabilities = new Set(auditRows.map((row) => row.capability));
    assert.ok(auditedCapabilities.has("meet.media.get"), `Expected meet.media.get in audit: ${[...auditedCapabilities]}`);
    assert.ok(auditedCapabilities.has("meet.media.recording.get"), `Expected meet.media.recording.get in audit: ${[...auditedCapabilities]}`);
    assert.ok(auditedCapabilities.has("meet.media.transcript.get"), `Expected meet.media.transcript.get in audit: ${[...auditedCapabilities]}`);

    // Admin disables meet.mediaApiAccess -> programmatic media API is refused!
    await ok("admin.setting.change", { key: "meet.mediaApiAccess", value: false, expectedVersion: 0 }, ada);
    const disabled = await app.capability("meet.media.get", { meeting: meeting.id }, ada);
    assert.ok(disabled.status === 403 || disabled.status === 409, `Expected refusal when meet.mediaApiAccess=false, got ${disabled.status}: ${JSON.stringify(disabled.body)}`);
  });
}
