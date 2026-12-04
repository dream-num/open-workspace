import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { AgentState, CallHostActNotice, CallPendingConfirmation } from "@open-workspace/core/call-agent";
import { CALL_AGENT_BOUNDS } from "@open-workspace/core/call-agent";
import type { CallRecordingStatus } from "@open-workspace/core/call-artifacts";
import type { CallSnapshot, JoinAnswer, ParticipantView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mediaStandIn } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Host controls by the appointed agent (MA8; docs/requirements-agent-host.md: AGH-170 to AGH-176, AGH-302,
 * HAT-56 to HAT-60; RTC-010, RTC-012, RTC-022, RTC-037), over HTTP and MCP, on both SQLite and PostgreSQL.
 */

const recorderScript = fileURLToPath(new URL("../../../tests/support/recorder.ts", import.meta.url));

interface AppointmentView {
  delegation?: AgentDelegation;
  participant?: ParticipantView;
  state?: AgentState;
  waiting?: boolean;
  settings?: Record<string, unknown>;
  pending?: CallPendingConfirmation[];
  activity?: CallHostActNotice[];
  actPolicies?: { capability: string; most: string; rule?: { key: string; level: string } }[];
}

async function recorderStandIn(t: TestContext, secret: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript], {
    env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret },
    stdio: ["ignore", "pipe", "inherit"],
  });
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
    child.once("exit", (code) => reject(new Error(`Recorder stand-in exited with ${code}`)));
  });
  return { url };
}

async function workspace(t: TestContext, engine: "sqlite" | "postgres", options: { recorder?: boolean } = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const mediaSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44010 }, webRtcServer: true });
  const recorderSecret = randomBytes(32).toString("hex");
  const recorder = options.recorder ? await recorderStandIn(t, recorderSecret) : undefined;
  let accounts!: AgentAccounts;
  let registry!: CapabilityRegistry;
  let delegations!: AgentDelegations;
  const probe: ServerModule = {
    manifest: { id: "hostcontrolsprobe", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [AGENT_ACCOUNTS, CAPABILITIES, AGENT_DELEGATIONS] },
    start(_ctx, services) {
      accounts = services.get(AGENT_ACCOUNTS);
      registry = services.get(CAPABILITIES);
      delegations = services.get(AGENT_DELEGATIONS);
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-ma8-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,notifications,models,copilot,rtc,meet,recording,hostcontrolsprobe",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    ...(recorder ? { WORKSPACE_RECORDING_URL: recorder.url, WORKSPACE_RECORDING_SECRET: recorderSecret, WORKSPACE_RECORDING_ALLOWED: "true" } : {}),
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, probe]).finally(() => { if (pg) t.after(() => pg.stop()); });

  const who: Record<string, Headers> = {
    olga: await app.person("olga", "owner"),
    ada: await app.person("ada", "member"),
    bob: await app.person("bob", "member"),
    cho: await app.person("cho", "member"),
    dan: await app.person("dan", "member"),
    gus: await app.person("gus", "guest"),
  };
  const mochi = await accounts.open("default", { id: "ada", name: "ada" }, "Mochi");

  const http = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const answer = await app.capability(id, input, who[as]);
    assert.equal(answer.status, 200, `${id} as ${as}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result && !body.result.isError, `${id} over MCP as ${as}: ${JSON.stringify(body)}`);
    return JSON.parse(body.result.content[0].text) as T;
  };
  const meeting = async (host: string, input: Record<string, unknown> = {}) => {
    const made = await http<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Team sync", cohosts: ["bob"], invitees: ["cho"], ...input,
    }, host);
    return made.meeting;
  };
  const join = async (code: string, as: string) =>
    (await http<{ join: JoinAnswer }>("meet.session.join", { code, clientKind: "page" }, as)).join;

  const acting = (delegation: AgentDelegation): ExecutionContext => withAppointment({
    workspace: "default",
    role: "member",
    actor: { id: "ada", name: "ada", kind: "person", agent: { id: mochi.id, name: mochi.label, onItsOwn: true } },
    scopes: ["read", "write"],
    channel: "mcp",
    requestId: randomUUID(),
  }, delegation);

  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 10_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }

  const events = async (type: string) =>
    ((await app.database.work.outbox.list({ workspace: "default", type, limit: 200 })) as unknown as { data: Record<string, any> }[]).reverse();

  const expectConfirmation = async (run: Promise<unknown>, what: string): Promise<string> => {
    let reqId = "";
    await assert.rejects(
      run,
      (err: unknown) => {
        if (!(err instanceof WorkspaceError) || err.code !== "forbidden") return false;
        const body = err.toBody();
        const detail = body.detail as { request?: { id?: string; state?: string } } | undefined;
        reqId = detail?.request?.state === "waiting" ? (detail.request.id ?? "") : "";
        return Boolean(reqId);
      },
      what,
    );
    return reqId;
  };

  return { app, media, delegations, who, mochi, http, tool, meeting, join, acting, eventually, events, expectConfirmation, registry: () => registry };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-56: agent admits by rule without asking, never denies, respects RTC-022 guest policy, and asks the host for external strangers (AGH-172)`, async (t) => {
    const ws = await workspace(t, engine);
    const mtg = await ws.meeting("ada", { access: "restricted", guests: true });
    const call = (await ws.join(mtg.code, "ada")).call.id;
    const appointed = await ws.http<AppointmentView>("meet.agent.appoint", { call }, "ada");
    const delegation = appointed.delegation!;
    const agent = ws.acting(delegation);

    // Uninvited organization member ("dan") joins a restricted meeting -> enters waiting room,
    // and Mochi automatically admits them by default rule (organization: true).
    await ws.join(mtg.code, "dan");
    const withDan = await ws.eventually(
      () => ws.http<CallSnapshot>("rtc.call.get", { call }, "ada"),
      (snap) => snap.participants.some((p) => p.user.id === "dan" && p.admission === "admitted"),
      "organization member dan admitted automatically by the agent",
    );
    assert.ok(withDan.participants.some((p) => p.user.id === "dan" && p.admission === "admitted"));

    // Uninvited external guest ("gus") joins -> stays waiting, Mochi creates an AP3 confirmation request for Ada.
    const gusJoin = await ws.join(mtg.code, "gus");
    assert.equal(gusJoin.admission.outcome, "wait");
    const waitingState = await ws.eventually(
      () => ws.tool<AppointmentView>("meet.agent.get", { call }, "ada"),
      (view) => (view.pending?.length ?? 0) >= 1 && view.pending!.some((req) => req.capability === "rtc.participant.admit"),
      "pending confirmation for admitting external guest gus",
    );
    const req = waitingState.pending!.find((entry) => entry.capability === "rtc.participant.admit")!;
    assert.equal(req.input?.participant, gusJoin.participant);

    // Gus is still waiting — never admitted without approval, and never turned away automatically.
    const beforeApprove = await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada");
    assert.equal(beforeApprove.participants.find((p) => p.user.id === "gus")?.admission, "waiting");

    // Hard invariant (AGH-172): the agent NEVER denies/turns anyone away from the waiting room.
    await assert.rejects(
      ws.registry().execute("rtc.participant.admit", { call, participant: gusJoin.participant, admit: false }, agent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
      "agent is strictly forbidden from denying a waiting participant",
    );

    // Ada approves in person (workspace.request.decide is HTTP-only per AGP-033/AGP-035) -> Mochi admits Gus once and attributes the act to Mochi.
    await ws.http("workspace.request.decide", { id: req.id, decision: "approve" }, "ada");
    await ws.eventually(
      () => ws.http<CallSnapshot>("rtc.call.get", { call }, "ada"),
      (snap) => snap.participants.some((p) => p.user.id === "gus" && p.admission === "admitted"),
      "guest gus admitted after host approves confirmation",
    );
    const afterAdmit = await ws.eventually(
      () => ws.http<AppointmentView>("meet.agent.get", { call }, "ada"),
      (view) => (view.activity ?? []).some((act) => act.action === "admit" && act.target?.user === "gus"),
      "agent-attributed admit activity recorded for gus",
    );
    const gusAct = afterAdmit.activity!.find((act) => act.action === "admit" && act.target?.user === "gus")!;
    assert.equal(gusAct.agent.id, ws.mochi.id);
    assert.equal(gusAct.agent.of, "ada");

    // RTC-022: if the meeting disables guests while a guest is waiting, the agent is refused from admitting them.
    const mtgNoGuests = await ws.meeting("ada", { access: "restricted", guests: true });
    const call2 = (await ws.join(mtgNoGuests.code, "ada")).call.id;
    const app2 = await ws.http<AppointmentView>("meet.agent.appoint", { call: call2, admitRule: { invited: true, organization: false } }, "ada");
    const gusWaiting2 = await ws.join(mtgNoGuests.code, "gus");
    await ws.http("meet.meeting.update", { meeting: mtgNoGuests.id, guests: false }, "ada");
    await assert.rejects(
      ws.registry().execute("rtc.participant.admit", { call: call2, participant: gusWaiting2.participant, admit: true }, ws.acting(app2.delegation!)),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
      "RTC-022: agent cannot admit a guest when the meeting disables guests",
    );
  });

  test(`${engine}: HAT-57: agent mutes a noisy participant with private notice naming agent, cannot unmute or enable mic/cam, and audits delegation (AGH-173, AGH-176, RTC-010, RTC-012)`, async (t) => {
    const ws = await workspace(t, engine);
    const mtg = await ws.meeting("ada");
    const call = (await ws.join(mtg.code, "ada")).call.id;
    const choJoin = await ws.join(mtg.code, "cho");
    await ws.join(mtg.code, "dan");
    const appointed = await ws.http<AppointmentView>("meet.agent.appoint", { call }, "ada");
    const delegation = appointed.delegation!;
    const agent = ws.acting(delegation);

    // Mochi mutes Cho with a reason (free host act, no confirmation needed).
    await ws.registry().execute("rtc.participant.restrict", {
      call, participant: choJoin.participant, stop: ["audio"], reason: "Background noise",
    }, agent);

    const snap = await ws.tool<CallSnapshot>("rtc.call.get", { call }, "cho");
    const choView = snap.participants.find((p) => p.user.id === "cho")!;
    assert.equal(choView.stopped.audio, true);

    // Private mute notice is visible to Cho and hosts (Ada), naming Mochi & reason, and NOT visible to Dan.
    const forCho = await ws.eventually(
      () => ws.http<AppointmentView>("meet.agent.get", { call }, "cho"),
      (view) => (view.activity ?? []).some((act) => act.action === "mute" && act.target?.user === "cho"),
      "private mute notice visible to Cho",
    );
    const muteNotice = forCho.activity!.find((act) => act.action === "mute" && act.target?.user === "cho")!;
    assert.equal(muteNotice.agent.id, ws.mochi.id);
    assert.equal(muteNotice.reason, "Background noise");
    assert.equal(muteNotice.private, true);

    const forDan = await ws.http<AppointmentView>("meet.agent.get", { call }, "dan");
    assert.equal((forDan.activity ?? []).some((act) => act.action === "mute" && act.target?.user === "cho"), false, "private mute notice is hidden from unrelated participant Dan");

    // Privacy invariant: call-wide SSE/business events (`rtc.call.changed`, `meet.agent.acted`) must NEVER leak Cho's private mute reason.
    const changedEvents = await ws.events("rtc.call.changed");
    assert.equal(changedEvents.some((e) => JSON.stringify(e.data).includes("Background noise") || "reason" in e.data || "targetUser" in e.data), false,
      "rtc.call.changed never leaks private mute reason or targetUser");
    const actedEvents = await ws.events("meet.agent.acted");
    assert.equal(actedEvents.some((e) => e.data.action === "mute" || JSON.stringify(e.data).includes("Background noise")), false,
      "meet.agent.acted never broadcasts private mute notices call-wide");

    // Cho receives a private notification explaining why and that they can unmute anytime.
    const choNotifs = await ws.eventually(
      () => ws.http<{ notifications: { title: string }[] }>("notifications.notification.list", { limit: 20 }, "cho"),
      (res) => (res.notifications ?? []).some((n) => n.title.includes("Background noise") && n.title.includes("Mochi")),
      "Cho receives private mute notification",
    );
    assert.ok(choNotifs.notifications.some((n) => n.title.includes("Background noise")));

    // Hard invariant (RTC-010, RTC-012): no capability turns a participant's microphone or camera ON,
    // and Cho keeps `media.publishAudio` in their own actions so they can unmute themselves locally at any time.
    const allCaps = ws.registry().definitions().map((c) => c.id);
    assert.equal(allCaps.some((id) => /unmute|unstop|enable.*audio|enable.*video/i.test(id)), false, "no server capability enables anyone's mic or camera (RTC-010, RTC-012)");
    const choSnap = await ws.http<CallSnapshot>("rtc.call.get", { call }, "cho");
    assert.equal(choSnap.participants.find((p) => p.user.id === "cho")!.stopped.audio, true);
    assert.ok(choSnap.you.actions.includes("media.publishAudio"), "Cho retains local permission to unmute themselves");

    // Audit record names the agent actor and delegation appointment id (AGH-176).
    const audits = await ws.http<{ capability: string; actor: { id: string; agent?: { id: string } }; operation?: { appointment?: string } }[]>(
      "admin.audit.list", { limit: 50 }, "olga",
    );
    const muteAudit = audits.find((entry) => entry.capability === "rtc.participant.restrict" && entry.actor.agent?.id === ws.mochi.id);
    assert.ok(muteAudit, "audit log records agent-attributed mute");
    assert.equal(muteAudit!.operation?.appointment, delegation.id);
  });

  test(`${engine}: HAT-58: ask-first removal & lock, approve once / decline does nothing, host configurable to free, and org narrowing policy wins (AGH-171, AGH-176)`, async (t) => {
    const ws = await workspace(t, engine);
    const mtg = await ws.meeting("ada");
    const call = (await ws.join(mtg.code, "ada")).call.id;
    const choJoin = await ws.join(mtg.code, "cho");
    const danJoin = await ws.join(mtg.code, "dan");
    const appointed = await ws.http<AppointmentView>("meet.agent.appoint", { call }, "ada");
    const delegation = appointed.delegation!;
    const agent = ws.acting(delegation);

    // Removing a participant asks Ada first by default.
    const reqId = await ws.expectConfirmation(
      ws.registry().execute("rtc.participant.remove", { call, participant: choJoin.participant }, agent),
      "rtc.participant.remove asks host first by default",
    );

    // Ada sees the pending request; Cho does not.
    const pendingForAda = await ws.http<AppointmentView>("meet.agent.get", { call }, "ada");
    assert.ok(pendingForAda.pending?.some((p) => p.id === reqId && p.capability === "rtc.participant.remove"));
    const pendingForCho = await ws.http<AppointmentView>("meet.agent.get", { call }, "cho");
    assert.equal(pendingForCho.pending, undefined);

    // Declining leaves Cho in the call.
    await ws.http("workspace.request.decide", { id: reqId, decision: "decline" }, "ada");
    await wait(200);
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada")).participants.find((p) => p.user.id === "cho")?.admission, "admitted");

    // Asking again and approving executes the removal once and records attribution.
    const reqId2 = await ws.expectConfirmation(
      ws.registry().execute("rtc.participant.remove", { call, participant: choJoin.participant }, agent),
      "second rtc.participant.remove asks host first",
    );
    await ws.http("workspace.request.decide", { id: reqId2, decision: "approve" }, "ada");
    await ws.eventually(
      () => ws.http<CallSnapshot>("rtc.call.get", { call }, "ada"),
      (snap) => snap.participants.find((p) => p.user.id === "cho")?.admission === "removed",
      "Cho removed once Ada approves",
    );
    const acted = await ws.eventually(
      () => ws.events("meet.agent.acted"),
      (list) => list.some((e) => e.data.action === "remove" && e.data.targetUser === "cho"),
      "meet.agent.acted emitted for removal",
    );
    assert.equal(acted.find((e) => e.data.action === "remove")?.data.agent, ws.mochi.id);
    assert.equal(acted.find((e) => e.data.action === "remove")?.data.onBehalfOf, "ada");

    // Locking the call (`rtc.call.update`) also asks Ada first by default.
    const lockReqId = await ws.expectConfirmation(
      ws.registry().execute("rtc.call.update", { call, locked: true }, agent),
      "rtc.call.update asks host first",
    );
    await ws.http("workspace.request.decide", { id: lockReqId, decision: "approve" }, "ada");
    await ws.eventually(
      () => ws.http<CallSnapshot>("rtc.call.get", { call }, "ada"),
      (snap) => snap.call.policy.locked === true,
      "call locked after Ada approves",
    );

    // Host updates appointment to allow removal without asking (`free`).
    const lists = {
      free: [...delegation.free, "rtc.participant.remove"],
      ask: delegation.ask.filter((c) => c !== "rtc.participant.remove"),
      never: delegation.never,
    };
    await ws.http("meet.agent.update", { call, revision: delegation.revision, lists }, "ada");
    await ws.registry().execute("rtc.participant.remove", { call, participant: danJoin.participant }, agent);
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada")).participants.find((p) => p.user.id === "dan")?.admission, "removed");

    // Organization sets `copilot.agentHostRemoveParticipant = "never"` -> narrowing policy overrides the host's `free` setting immediately!
    await ws.http("admin.setting.change", { key: "copilot.agentHostRemoveParticipant", value: "never", expectedVersion: 0 }, "olga");
    const afterPolicy = await ws.http<AppointmentView>("meet.agent.get", { call }, "ada");
    const removePolicy = afterPolicy.actPolicies?.find((entry) => entry.capability === "rtc.participant.remove");
    assert.equal(removePolicy?.most, "never");
    assert.equal(removePolicy?.rule?.key, "copilot.agentHostRemoveParticipant");

    const bobParticipant = (await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada")).participants.find((p) => p.user.id === "ada")!;
    await assert.rejects(
      ws.registry().execute("rtc.participant.remove", { call, participant: bobParticipant.id }, agent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden" && /copilot\.agentHostRemoveParticipant/.test(JSON.stringify(err.toBody())),
      "organization narrowing rule forbids removal even when host moved it to free",
    );
  });

  test(`${engine}: HAT-59: agent recording start asks first & attributes starter, stops its own recording freely, asks before stopping a person's recording, attendance & end call (AGH-171, AGH-174, RTC-037)`, async (t) => {
    const ws = await workspace(t, engine, { recorder: true });
    const mtg = await ws.meeting("ada");
    const call = (await ws.join(mtg.code, "ada")).call.id;
    await ws.join(mtg.code, "bob");

    // Appointing with `attendance: true` automatically turns attendance tracking on (AGH-174).
    const appointed = await ws.http<AppointmentView>("meet.agent.appoint", { call, attendance: true }, "ada");
    const delegation = appointed.delegation!;
    const agent = ws.acting(delegation);

    const attendance = await ws.eventually(
      () => ws.registry().execute("meet.attendance.get", { meeting: mtg.id, call }, agent) as Promise<{ enabled: boolean }>,
      (res) => res.enabled === true,
      "attendance enabled automatically when configured on appointment",
    );
    assert.equal(attendance.enabled, true);

    // Security invariant (B2): an unmarked agent (no appointmentMark) and a held appointed agent are BOTH refused
    // from recording.recording.start / recording.recording.stop even while Ada is admitted in the call.
    const unmarkedAgent: ExecutionContext = {
      workspace: "default",
      role: "member",
      actor: { id: "ada", name: "ada", kind: "person", agent: { id: ws.mochi.id, name: ws.mochi.label, onItsOwn: true } },
      scopes: ["read", "write"],
      channel: "mcp",
      requestId: randomUUID(),
    };
    await assert.rejects(
      ws.registry().execute("recording.recording.start", { call }, unmarkedAgent),
      (err: unknown) => err instanceof WorkspaceError && (err.code === "forbidden" || err.code === "not_found"),
      "unmarked agent cannot inherit Ada's host membership to start recording",
    );
    await ws.http("meet.agent.hold", { call }, "ada");
    await assert.rejects(
      ws.registry().execute("recording.recording.start", { call }, agent),
      (err: unknown) => err instanceof WorkspaceError && (err.code === "forbidden" || err.code === "not_found"),
      "held agent cannot fall through to Ada's host membership to start recording",
    );
    await ws.http("meet.agent.resume", { call }, "ada");

    // Starting recording by agent asks Ada first.
    const startRecReq = await ws.expectConfirmation(
      ws.registry().execute("recording.recording.start", { call }, agent),
      "recording.recording.start asks host first",
    );
    await ws.http("workspace.request.decide", { id: startRecReq, decision: "approve" }, "ada");

    // Recording starts with `startedByAgent` naming Mochi and visible to everyone (RTC-037, AGH-176).
    const status = await ws.eventually(
      () => ws.tool<CallRecordingStatus>("recording.call.get", { call }, "bob"),
      (st) => st.recording !== undefined && (st.recording.state === "requested" || st.recording.state === "recording"),
      "recording started with agent attribution",
    );
    assert.equal(status.recording?.startedByAgent?.id, ws.mochi.id);
    assert.equal(status.recording?.startedByAgent?.delegation, delegation.id);

    // Security invariant (B2): neither an unmarked agent nor a held agent can stop an active recording via human fallthrough.
    await assert.rejects(
      ws.registry().execute("recording.recording.stop", { call }, unmarkedAgent),
      (err: unknown) => err instanceof WorkspaceError && (err.code === "forbidden" || err.code === "not_found"),
      "unmarked agent cannot inherit Ada's host membership to stop recording",
    );
    await ws.http("meet.agent.hold", { call }, "ada");
    await assert.rejects(
      ws.registry().execute("recording.recording.stop", { call }, agent),
      (err: unknown) => err instanceof WorkspaceError && (err.code === "forbidden" || err.code === "not_found"),
      "held agent cannot fall through to Ada's host membership to stop recording",
    );
    await ws.http("meet.agent.resume", { call }, "ada");

    // Stopping a recording the agent itself started runs WITHOUT asking (guard returns "free").
    await ws.registry().execute("recording.recording.stop", { call }, agent);
    await ws.eventually(
      () => ws.http<CallRecordingStatus>("recording.call.get", { call }, "ada"),
      (st) => !st.recording || st.recording.state === "finalizing" || st.recording.state === "ready" || st.recording.state === "failed" || st.recording.state === "partial",
      "agent stopped its own recording without asking",
    );

    // Wait until no active recording blocks starting a new one, then Bob (human co-host) starts a recording.
    await ws.eventually(
      () => ws.http<CallRecordingStatus>("recording.call.get", { call }, "bob"),
      (st) => !st.recording || (st.recording.state !== "requested" && st.recording.state !== "recording"),
      "previous recording finished stopping",
    );
    await ws.http("recording.recording.start", { call }, "bob");
    const humanRec = await ws.eventually(
      () => ws.http<CallRecordingStatus>("recording.call.get", { call }, "ada"),
      (st) => st.recording !== undefined && (st.recording.state === "requested" || st.recording.state === "recording") && !st.recording.startedByAgent,
      "human co-host started recording",
    );
    assert.equal(humanRec.recording?.startedByAgent, undefined);

    // Stopping a recording a PERSON started ASKS Ada first (guard returns "ask").
    const stopHumanReq = await ws.expectConfirmation(
      ws.registry().execute("recording.recording.stop", { call }, agent),
      "stopping a recording started by a person asks host first",
    );
    await ws.http("workspace.request.decide", { id: stopHumanReq, decision: "approve" }, "ada");
    await ws.eventually(
      () => ws.http<CallRecordingStatus>("recording.call.get", { call }, "ada"),
      (st) => !st.recording || (st.recording.state !== "requested" && st.recording.state !== "recording"),
      "recording stopped after host approves",
    );

    // Ending the call for everyone asks Ada first; approving ends the call.
    const endReq = await ws.expectConfirmation(
      ws.registry().execute("rtc.call.end", { call }, agent),
      "rtc.call.end asks host first",
    );
    await ws.http("workspace.request.decide", { id: endReq, decision: "approve" }, "ada");
    await ws.eventually(
      () => ws.http<CallSnapshot>("rtc.call.get", { call }, "ada"),
      (snap) => snap.call.state === "ended",
      "call ended after host approves confirmation",
    );
  });

  test(`${engine}: HAT-60: take over withdraws pending confirmations & blocks all host acts immediately; resume restores; stop ends within 5s and only stops one occurrence of a series (AGH-175, AGH-302)`, async (t) => {
    const ws = await workspace(t, engine);
    const weekly = await ws.meeting("ada", { start: Date.now() + 3_600_000, end: Date.now() + 7_200_000, recurrence: "FREQ=WEEKLY" });
    await ws.http("meet.agent.appoint", { meeting: weekly.id, series: true }, "ada");
    const call = (await ws.join(weekly.code, "ada")).call.id;
    const bobJoin = await ws.join(weekly.code, "bob");
    const choJoin = await ws.join(weekly.code, "cho");
    const appointed = await ws.eventually(
      () => ws.http<AppointmentView>("meet.agent.get", { call }, "ada"),
      (view) => view.delegation !== undefined && view.participant?.endpoints[0]?.state === "connected",
      "agent joined first occurrence of weekly series",
    );
    const delegation = appointed.delegation!;
    const agent = ws.acting(delegation);

    // Create a pending confirmation request.
    const pendingId = await ws.expectConfirmation(
      ws.registry().execute("rtc.participant.remove", { call, participant: choJoin.participant }, agent),
      "pending confirmation created before hold",
    );
    assert.ok((await ws.http<AppointmentView>("meet.agent.get", { call }, "ada")).pending?.some((p) => p.id === pendingId));

    // Co-host Bob takes over ("hold"): pending confirmations are withdrawn immediately!
    await ws.tool("meet.agent.hold", { call }, "bob");
    const heldView = await ws.http<AppointmentView>("meet.agent.get", { call }, "ada");
    assert.equal(heldView.state, "held");
    assert.deepEqual(heldView.pending ?? [], []);
    const withdrawn = await ws.http<{ state: string }>("workspace.request.get", { id: pendingId }, "ada");
    assert.equal(withdrawn.state, "cancelled");

    // While held, ANY host act (even a free one like mute) is strictly refused!
    await assert.rejects(
      ws.registry().execute("rtc.participant.restrict", { call, participant: choJoin.participant, stop: ["audio"] }, agent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden" && /took over|held/i.test(err.message),
      "agent cannot perform host acts while held",
    );

    // Appointer Ada resumes hosting -> host acts work again.
    await ws.http("meet.agent.resume", { call }, "ada");
    await ws.registry().execute("rtc.participant.restrict", { call, participant: choJoin.participant, stop: ["audio"], reason: "Echo" }, agent);
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call }, "cho")).participants.find((p) => p.user.id === "cho")?.stopped.audio, true);

    // Stopping by `{ call }` ends this occurrence within 5s, while keeping the recurring series waiting for future occurrences.
    const startedStop = Date.now();
    await ws.tool("meet.agent.stop", { call }, "ada");
    assert.ok(Date.now() - startedStop < CALL_AGENT_BOUNDS.stopSeconds * 1000, "stop completed within 5 seconds (AGH-302)");
    const seriesState = await ws.http<AppointmentView>("meet.agent.get", { meeting: weekly.id }, "ada");
    assert.equal(seriesState.waiting, true, "stopping one occurrence leaves the recurring series waiting");

    // After stop, the revoked delegation cannot execute host acts.
    await assert.rejects(
      ws.registry().execute("rtc.participant.restrict", { call, participant: choJoin.participant, stop: ["audio"] }, agent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
      "revoked agent cannot perform host acts",
    );
  });
}
