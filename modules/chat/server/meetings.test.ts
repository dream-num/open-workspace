import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { MESSAGE } from "@open-workspace/chat-contracts";
import { AUDIENCE_DEFAULTS, type AudienceVerdict } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { createTimeService } from "@open-workspace/intl/time";
import type { Audiences } from "@open-workspace/server-core/audiences";
import { chatAudience } from "./audience.ts";
import { memoryChat } from "./memory.ts";
import { spaceMeetings, MEETING_REMINDER_TASK, MEETING_START_TASK, type MeetingTask } from "./meetings.ts";
import { spaceAgents } from "./space-agent.ts";
import { standInDelegations, standInHostActs, standInRuns } from "./space-agent.testing.ts";
import { createChat } from "./service.ts";
import { matrixProvider } from "./providers/matrix.ts";
import { chatSettingsOf, chatSettings } from "./settings.ts";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { fakeDrive, KEY, startHomeserver } from "./testing-setup.ts";

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const MONDAY_8AM = Date.parse("2026-12-07T08:00:00.000Z");

async function setup() {
  let clock = MONDAY_8AM;
  const now = () => clock;
  const time = createTimeService({ clock: { now: () => new Date(clock).toISOString() } });
  const repository = memoryChat();
  const configRepo = memoryConfig();
  const configuration = createConfiguration({
    repository: configRepo,
    definitions: chatSettings,
    deployment: { values: new Map(), sources: new Map() } as never,
    secrets: { seal: async (v: string) => v, open: async (v: string) => v, remove: async () => {} } as never,
  });
  const settings = chatSettingsOf(configuration);
  const provider = matrixProvider(async () => ({ url: homeserver.url, jwtKey: KEY, issuer: "open-workspace", audience: "open-workspace-chat", serverName: "chat.test" }));
  const hostActs = standInHostActs();
  const delegations = standInDelegations({ now, hostActs });
  const runs = standInRuns();

  const people = new Map([
    ["ada", { id: "ada", name: "Ada Lovelace", email: "ada@test" }],
    ["bob", { id: "bob", name: "Bob Kahn", email: "bob@test" }],
    ["carol", { id: "carol", name: "Carol Shaw", email: "carol@test" }],
    ["dana", { id: "dana", name: "Dana Scott", email: "dana@test" }],
    ["erin", { id: "erin", name: "Erin Late", email: "erin@test" }],
    ["outsider", { id: "outsider", name: "Eve Outsider", email: "eve@test" }],
  ]);
  const memberships = {
    roles: async (_w: string, ids: string[]) => new Map(ids.filter((id) => people.has(id)).map((id) => [id, "member" as const])),
    people: async (_w: string, ids: string[]) => ids.flatMap((id) => people.has(id) ? [people.get(id)!] : []),
  };
  const drive = fakeDrive();

  let agentsRef: ReturnType<typeof spaceAgents> | undefined;
  const chat = createChat({
    repository, provider, settings, memberships: memberships as never, documents: drive.documents, authorization: drive.authorization,
    spaceAgents: {
      shown: async (ctx, convs) => await agentsRef?.shown(ctx, convs) ?? new Map(),
      availability: async (ctx) => await agentsRef?.availability(ctx) ?? false,
      currentReader: async (w, c, id) => await agentsRef?.currentReader(w, c, id) ?? false,
      named: async (w, c) => agentsRef?.named(w, c),
      mentionNames: async (w, c, ids) => await agentsRef?.mentionNames(w, c, ids) ?? new Map(),
    },
    now,
  });
  drive.follow(async (conversation) => (await repository.members("default", conversation)).filter((member) => member.state === "active").map((member) => member.user));

  const mine = chatAudience(chat, repository, memberships as never);
  const audienceCtx = (workspace: string, principal: { id: string; role: WorkspaceRole }): ExecutionContext =>
    ({ workspace, role: principal.role, actor: { id: principal.id, name: principal.id, kind: "person" }, scopes: ["read"], channel: "automation", requestId: `aud-${principal.id}` });
  const audiences: Audiences = {
    register() {}, registerReader() {},
    async of(place) { return mine.source.present(place.workspace, place.id); },
    async readable(audience, resources) {
      const current = await mine.source.present(audience.workspace, audience.place.id);
      const same = current?.revision === audience.revision && current.principals.length <= AUDIENCE_DEFAULTS.principals;
      const verdicts: AudienceVerdict[] = [];
      for (const resource of resources) {
        if (!same) { verdicts.push({ resource, readable: false, reason: "unreadable" }); continue; }
        let ok = true;
        for (const principal of current!.principals) {
          const reader = audienceCtx(audience.workspace, principal);
          if (resource.type === MESSAGE) {
            const [reads] = await mine.reader.reads(reader, [resource]);
            if (!reads) { ok = false; break; }
          } else if (resource.type === "drive.file") {
            const reads = await drive.documents.allowed({ workspace: audience.workspace, user: principal.id, context: reader }, resource.id, "read");
            if (!reads) { ok = false; break; }
          } else {
            ok = false; break;
          }
        }
        verdicts.push({ resource, readable: ok });
      }
      return verdicts;
    },
  };
  const agents = spaceAgents({
    chat, repository, settings,
    delegations: () => delegations.port,
    hostActs: () => hostActs,
    accounts: () => ({
      forPerson: async (_w: string, person: string) => person === "ada" ? { id: "agent-ada", workspace: "default", person: "ada", name: "Mochi", active: true } : undefined,
    } as never),
    runs: () => runs.port,
    memberships: memberships as never,
    now,
  });
  agentsRef = agents;
  agents.link();

  const executed: { capability: string; input: Record<string, unknown>; actor: string }[] = [];
  const scheduled: { kind: string; task: unknown; runAfter: number; key: string }[] = [];
  const zones: Record<string, string> = {
    ada: "America/New_York",
    bob: "America/New_York",
    carol: "Europe/London",
    dana: "Europe/London",
  };
  let eventCount = 0;
  let meetCount = 0;
  let docCount = 0;
  let beforeMeetCreate: (() => Promise<void>) | undefined;
  let beforeDocCreate: (() => Promise<void>) | undefined;
  let summaryById = new Map<string, { call: string; owner: string; revision: number; items: { id: string; kind: "decision" | "action"; text: string; evidence: { transcriptRevision: number; segmentId: string; startMs: number; endMs: number }[] }[]; document?: string }>();

  const registry = {
    definitions: () => [
      { id: "calendar.freebusy.query" },
      { id: "calendar.event.create" },
      { id: "meet.meeting.create" },
      { id: "office.document.create" },
      { id: "office.doc.write" },
    ],
    async execute(id: string, input: Record<string, unknown>, context: ExecutionContext) {
      executed.push({ capability: id, input, actor: context.actor.id });
      if (id === "calendar.freebusy.query") {
        const list = (input.people as string[]) ?? [];
        return {
          from: input.from, to: input.to,
          calendars: list.map((person) => ({
            calendar: `primary:${person}`,
            person,
            busy: person === "ada"
              ? [{ start: "2026-12-07T14:00:00.000Z", end: "2026-12-07T15:00:00.000Z" }]
              : person === "carol"
                ? [{ start: "2026-12-07T15:00:00.000Z", end: "2026-12-07T15:30:00.000Z" }]
                : [],
          })),
        };
      }
      if (id === "meet.meeting.create") {
        if (beforeMeetCreate) await beforeMeetCreate();
        meetCount += 1;
        return { meeting: { id: `meet-${meetCount}`, code: `abc-defg-00${meetCount}`, link: `#/meet/abc-defg-00${meetCount}` } };
      }
      if (id === "calendar.event.create") {
        eventCount += 1;
        return { id: `evt-${eventCount}` };
      }
      if (id === "office.document.create") {
        if (beforeDocCreate) await beforeDocCreate();
        docCount += 1;
        const docId = `doc-${docCount}`;
        drive.add(docId, context.actor.id, String(input.name ?? "Minutes"), []);
        drive.files.get(docId)!.kind = "doc";
        return { id: docId };
      }
      if (id === "office.doc.write") {
        return { ok: true };
      }
      throw new Error(`Unexpected capability ${id}`);
    },
  } as unknown as CapabilityRegistry;

  const meetings = spaceMeetings({
    chat, repository, agents,
    registry: () => registry,
    audiences: () => audiences,
    documents: drive.documents,
    minutesSource: () => ({
      async read() { return ""; },
      async describe(_w, id) { return summaryById.get(id); },
    }),
    time,
    localization: async (_w, user) => ({ uiLocale: "en-US", timeZone: (user && zones[user]) || "UTC" }),
    reminderDefault: async () => 10,
    schedule: async (kind, task, runAfter, key) => { scheduled.push({ kind, task, runAfter, key }); },
    now,
  });

  const ctx = (id: string, agent?: boolean): ExecutionContext => ({
    workspace: "default", role: "member",
    actor: { id, name: people.get(id)?.name ?? id, kind: "person", ...(agent ? { agent: { id: "agent-ada", name: "Mochi" } } : {}) },
    scopes: ["read", "write"], channel: "http", requestId: `req-${Math.random()}`,
  });

  const space = await chat.create(ctx("ada"), { kind: "space", name: "Engineering", people: ["bob", "carol", "dana"] });
  await agents.capabilities.find((c) => c.definition.id === "chat.agent.appoint")!.run(
    { conversation: space.id, duties: ["answering", "meetings"] }, ctx("ada"),
  );
  const root = await chat.send(ctx("ada"), { conversation: space.id, text: "Let's align on the Q4 rollout checklist." });

  const cap = (id: string) => meetings.capabilities(async () => ({ state: "ready" })).find((c) => c.definition.id === id)!;
  return {
    space, root, meetings, cap, ctx, executed, scheduled, chat, repository, delegations, drive, summaryById,
    setBeforeMeetCreate: (fn: (() => Promise<void>) | undefined) => { beforeMeetCreate = fn; },
    setBeforeDocCreate: (fn: (() => Promise<void>) | undefined) => { beforeDocCreate = fn; },
    advanceTo: (ms: number) => { clock = ms; },
    counts: () => ({ eventCount, meetCount, docCount }),
  };
}

test("proposes 3 free slots across 2 time zones using free/busy only, never reads event titles, and enforces confirmation rules (HAT-92, HAT-93, HAT-94)", async () => {
  const env = await setup();

  // Non-member cannot propose meetings in the space.
  await assert.rejects(async () => await env.cap("chat.meeting.propose").run({ conversation: env.space.id }, env.ctx("outsider")));

  // Propose a 30-minute meeting in the thread for all 4 members across NY and London.
  const proposed = await env.cap("chat.meeting.propose").run({
    conversation: env.space.id, thread: env.root.id, title: "Q4 rollout sync", durationMinutes: 30,
  }, env.ctx("ada")) as { meeting: { id: string; state: string; slots: { index: number; start: string; end: string; votes: string[] }[]; agenda: string }; message: string };

  assert.equal(proposed.meeting.state, "proposed");
  assert.equal(proposed.meeting.slots.length, 3);
  assert.equal(proposed.meeting.slots[0].start, "2026-12-07T15:30:00.000Z");
  assert.equal(proposed.meeting.slots[0].end, "2026-12-07T16:00:00.000Z");
  // Privacy: ONLY calendar.freebusy.query was called; no calendar.event.list or calendar.event.get!
  assert.deepEqual(env.executed.map((entry) => entry.capability), ["calendar.freebusy.query"]);
  // Unconfirmed proposal created NO Calendar event and NO Meet meeting.
  assert.deepEqual(env.counts(), { eventCount: 0, meetCount: 0, docCount: 0 });

  // Members vote on slot 0.
  const voted = await env.cap("chat.meeting.vote").run({
    conversation: env.space.id, meeting: proposed.meeting.id, slot: 0,
  }, env.ctx("bob")) as { meeting: { slots: { votes: string[] }[] } };
  assert.deepEqual(voted.meeting.slots[0].votes, ["bob"]);

  // Another member (not the asker) cannot confirm, and an agent cannot confirm.
  await assert.rejects(async () => await env.cap("chat.meeting.confirm").run({ conversation: env.space.id, meeting: proposed.meeting.id, slot: 0 }, env.ctx("bob")), /Only the member who asked/);
  await assert.rejects(async () => await env.cap("chat.meeting.confirm").run({ conversation: env.space.id, meeting: proposed.meeting.id, slot: 0 }, env.ctx("ada", true)), /confirm it in person/);
  assert.deepEqual(env.counts(), { eventCount: 0, meetCount: 0, docCount: 0 });

  // Asker confirms slot 0 in person -> creates 1 Meet meeting and 1 Calendar event with link, agenda, guests, and thread attachment.
  const confirmed = await env.cap("chat.meeting.confirm").run({
    conversation: env.space.id, meeting: proposed.meeting.id, slot: 0,
  }, env.ctx("ada")) as { meeting: { state: string; calendarEventId: string; meetId: string; meetLink: string } };
  assert.equal(confirmed.meeting.state, "scheduled");
  assert.equal(confirmed.meeting.calendarEventId, "evt-1");
  assert.equal(confirmed.meeting.meetId, "meet-1");
  assert.equal(confirmed.meeting.meetLink, "#/meet/abc-defg-001");
  assert.deepEqual(env.counts(), { eventCount: 1, meetCount: 1, docCount: 0 });

  // Confirming again with the same slot is idempotent (invitations go out once).
  const confirmedAgain = await env.cap("chat.meeting.confirm").run({
    conversation: env.space.id, meeting: proposed.meeting.id, slot: 0,
  }, env.ctx("ada")) as { meeting: { calendarEventId: string } };
  assert.equal(confirmedAgain.meeting.calendarEventId, "evt-1");
  assert.deepEqual(env.counts(), { eventCount: 1, meetCount: 1, docCount: 0 });

  // Reminder and start tasks were scheduled at start - 10 min and start.
  const remindTask = env.scheduled.find((task) => task.kind === MEETING_REMINDER_TASK);
  const startTask = env.scheduled.find((task) => task.kind === MEETING_START_TASK);
  assert.ok(remindTask);
  assert.ok(startTask);
  assert.equal(remindTask.runAfter, Date.parse("2026-12-07T15:20:00.000Z"));
  assert.equal(startTask.runAfter, Date.parse("2026-12-07T15:30:00.000Z"));

  // Advance clock to reminder time and start time -> reminder then rich meeting card posted in the thread.
  env.advanceTo(remindTask.runAfter);
  const reminded = await env.meetings.remindDue("default", remindTask.task as MeetingTask, { id: "t-rem", correlationid: "t-rem" });
  assert.equal(reminded.reminded, true);

  env.advanceTo(startTask.runAfter);
  const started = await env.meetings.startDue("default", startTask.task as MeetingTask, { id: "t-start", correlationid: "t-start" });
  assert.equal(started.started, true);

  const threadPage = await env.chat.messages(env.ctx("bob"), { conversation: env.space.id, thread: env.root.id });
  assert.ok(threadPage.messages.some((message) => message.id === reminded.message && message.text.includes("10 minutes")));
  const startMsg = threadPage.messages.find((message) => message.id === started.message);
  assert.ok(startMsg?.meeting);
  assert.equal(startMsg.meeting.link, "#/meet/abc-defg-001");
  assert.equal(startMsg.meeting.title, "Q4 rollout sync");
  assert.equal(startMsg.meeting.start, "2026-12-07T15:30:00.000Z");

  // Running reminder/start tasks a second time is a no-op.
  assert.equal((await env.meetings.remindDue("default", remindTask.task as MeetingTask, { id: "t-rem-2", correlationid: "t-rem-2" })).reminded, false);
  assert.equal((await env.meetings.startDue("default", startTask.task as MeetingTask, { id: "t-start-2", correlationid: "t-start-2" })).started, false);
});

test("revoking the space agent appointment before reminder/start prevents posting (AGH-004)", async () => {
  const env = await setup();
  const proposed = await env.cap("chat.meeting.propose").run({
    conversation: env.space.id, thread: env.root.id, title: "Sync", durationMinutes: 30,
  }, env.ctx("ada")) as { meeting: { id: string } };
  await env.cap("chat.meeting.confirm").run({ conversation: env.space.id, meeting: proposed.meeting.id, slot: 0 }, env.ctx("ada"));

  const active = (await env.delegations.port.inForce("default", { type: "chat.conversation", id: env.space.id }))[0]!;
  await env.delegations.port.end(env.ctx("ada"), active.id, "stopped");

  const remindTask = env.scheduled.find((task) => task.kind === MEETING_REMINDER_TASK)!;
  const startTask = env.scheduled.find((task) => task.kind === MEETING_START_TASK)!;
  assert.equal((await env.meetings.remindDue("default", remindTask.task as MeetingTask, { id: "r1", correlationid: "r1" })).reminded, false);
  assert.equal((await env.meetings.startDue("default", startTask.task as MeetingTask, { id: "s1", correlationid: "s1" })).started, false);
});

test("B2: revoked appointment fails before free/busy query, and restricted history hides earlier meetings and blocks AX2 posts", async () => {
  const env = await setup();

  // Revoke appointment before proposing -> standing() stops BEFORE calling calendar.freebusy.query!
  const active = (await env.delegations.port.inForce("default", { type: "chat.conversation", id: env.space.id }))[0]!;
  await env.delegations.port.end(env.ctx("ada"), active.id, "stopped");
  await assert.rejects(
    async () => await env.cap("chat.meeting.propose").run({ conversation: env.space.id, thread: env.root.id, durationMinutes: 30 }, env.ctx("ada")),
    /appointment is no longer in force/,
  );
  assert.deepEqual(env.executed, []);

  // Re-appoint in a fresh space and test history visibility + AX2 check.
  const env2 = await setup();
  const proposed = await env2.cap("chat.meeting.propose").run({
    conversation: env2.space.id, thread: env2.root.id, title: "Private history sync", durationMinutes: 30,
  }, env2.ctx("ada")) as { meeting: { id: string } };

  // Add Erin with history: none -> Erin cannot read root, so get/vote reject not_found and list filters it out.
  await env2.chat.addMembers(env2.ctx("ada"), { conversation: env2.space.id, people: ["erin"], history: { mode: "none" } });
  await assert.rejects(async () => await env2.cap("chat.meeting.get").run({ conversation: env2.space.id, meeting: proposed.meeting.id }, env2.ctx("erin")), /no such meeting/);
  await assert.rejects(async () => await env2.cap("chat.meeting.vote").run({ conversation: env2.space.id, meeting: proposed.meeting.id, slot: 0 }, env2.ctx("erin")), /no such meeting/);
  const erinList = await env2.cap("chat.meeting.list").run({ conversation: env2.space.id }, env2.ctx("erin")) as { meetings: unknown[] };
  assert.deepEqual(erinList.meetings, []);

  // Confirm as Ada -> remindDue and startDue fail closed under AX2 because Erin cannot read the thread root!
  await env2.cap("chat.meeting.confirm").run({ conversation: env2.space.id, meeting: proposed.meeting.id, slot: 0 }, env2.ctx("ada"));
  const remindTask = env2.scheduled.find((task) => task.kind === MEETING_REMINDER_TASK)!;
  const startTask = env2.scheduled.find((task) => task.kind === MEETING_START_TASK)!;
  assert.deepEqual(await env2.meetings.remindDue("default", remindTask.task as MeetingTask, { id: "r2", correlationid: "r2" }), { reminded: false, reason: "audience" });
  assert.deepEqual(await env2.meetings.startDue("default", startTask.task as MeetingTask, { id: "s2", correlationid: "s2" }), { started: false, reason: "audience" });
});

test("B1: postMinutes blocks unappointed agents and non-organizer external files, and minutesDue enforces AX2 audience check", async () => {
  const env = await setup();
  const proposed = await env.cap("chat.meeting.propose").run({
    conversation: env.space.id, thread: env.root.id, title: "Launch review", durationMinutes: 30,
  }, env.ctx("ada")) as { meeting: { id: string } };
  await env.cap("chat.meeting.confirm").run({ conversation: env.space.id, meeting: proposed.meeting.id, slot: 0 }, env.ctx("ada"));

  // Promote Bob to space manager to test non-organizer manager attaching an arbitrary external file.
  await env.chat.setRole(env.ctx("ada"), { conversation: env.space.id, user: "bob", role: "manager" });
  env.drive.add("bob-doc", "bob", "Secret doc", []);
  env.drive.files.get("bob-doc")!.kind = "doc";
  env.drive.add("ada-sheet", "ada", "Budget", []);
  env.drive.files.get("ada-sheet")!.kind = "sheet";
  env.drive.add("ada-doc", "ada", "Minutes doc", []);
  env.drive.files.get("ada-doc")!.kind = "doc";

  // An agent calling postMinutes outside its space appointment (even with Ada's id) is refused.
  await assert.rejects(
    async () => await env.cap("chat.meeting.minutes.post").run({ conversation: env.space.id, meeting: proposed.meeting.id, decisions: ["Go"] }, env.ctx("ada", true)),
    /Only the meeting organizer/,
  );
  // A non-organizer manager cannot attach an arbitrary external Drive file under the space agent's name.
  await assert.rejects(
    async () => await env.cap("chat.meeting.minutes.post").run({ conversation: env.space.id, meeting: proposed.meeting.id, file: "bob-doc" }, env.ctx("bob")),
    /Only the meeting organizer in person/,
  );
  // Even the organizer cannot attach a non-document file (e.g. a sheet) as meeting minutes.
  await assert.rejects(
    async () => await env.cap("chat.meeting.minutes.post").run({ conversation: env.space.id, meeting: proposed.meeting.id, file: "ada-sheet" }, env.ctx("ada")),
    /must be a Drive document/,
  );

  // If an uninvited member (Erin) joins with full history, automatic minutesDue withholds private transcript highlights (AGH-010).
  await env.chat.addMembers(env.ctx("ada"), { conversation: env.space.id, people: ["erin"], history: { mode: "all" } });
  env.summaryById.set("sum-1", { call: "call-1", owner: "ada", revision: 1, items: [{ id: "i1", kind: "decision", text: "Private decision", evidence: [] }] });
  const withheld = await env.meetings.minutesDue("default", { conversation: env.space.id, meeting: proposed.meeting.id, summary: "sum-1" }, { id: "m1", correlationid: "m1" });
  assert.deepEqual(withheld, { posted: false, reason: "audience" });

  // Organizer in person posting an explicit valid Drive doc succeeds.
  const posted = await env.cap("chat.meeting.minutes.post").run({
    conversation: env.space.id, meeting: proposed.meeting.id, file: "ada-doc", decisions: ["Ship Friday"],
  }, env.ctx("ada")) as { file: string; message: string };
  assert.equal(posted.file, "ada-doc");
  assert.ok(posted.message);
});

test("B3: concurrent confirm() and postMinutes() claims prevent duplicate Meet rooms, Calendar events, and Office docs", async () => {
  const env = await setup();
  const proposed = await env.cap("chat.meeting.propose").run({
    conversation: env.space.id, thread: env.root.id, title: "Concurrency sync", durationMinutes: 30,
  }, env.ctx("ada")) as { meeting: { id: string } };

  // Pause inside meet.meeting.create while a second confirm() runs concurrently.
  let releaseMeet!: () => void;
  let meetStarted!: () => void;
  const meetGate = new Promise<void>((resolve) => { releaseMeet = resolve; });
  const meetEntered = new Promise<void>((resolve) => { meetStarted = resolve; });
  env.setBeforeMeetCreate(async () => { meetStarted(); await meetGate; });

  const firstConfirm = env.cap("chat.meeting.confirm").run({ conversation: env.space.id, meeting: proposed.meeting.id, slot: 0 }, env.ctx("ada"));
  await meetEntered;
  await assert.rejects(
    async () => await env.cap("chat.meeting.confirm").run({ conversation: env.space.id, meeting: proposed.meeting.id, slot: 0 }, env.ctx("ada")),
    /already being confirmed/,
  );
  releaseMeet();
  await firstConfirm;
  env.setBeforeMeetCreate(undefined);
  assert.deepEqual(env.counts(), { eventCount: 1, meetCount: 1, docCount: 0 });

  // Pause inside office.document.create while a second postMinutes() runs concurrently.
  let releaseDoc!: () => void;
  let docStarted!: () => void;
  const docGate = new Promise<void>((resolve) => { releaseDoc = resolve; });
  const docEntered = new Promise<void>((resolve) => { docStarted = resolve; });
  env.setBeforeDocCreate(async () => { docStarted(); await docGate; });

  const firstMinutes = env.cap("chat.meeting.minutes.post").run({ conversation: env.space.id, meeting: proposed.meeting.id, decisions: ["Ship"] }, env.ctx("ada"));
  await docEntered;
  await assert.rejects(
    async () => await env.cap("chat.meeting.minutes.post").run({ conversation: env.space.id, meeting: proposed.meeting.id, decisions: ["Ship"] }, env.ctx("ada")),
    /already being posted/,
  );
  releaseDoc();
  await firstMinutes;
  env.setBeforeDocCreate(undefined);
  assert.deepEqual(env.counts(), { eventCount: 1, meetCount: 1, docCount: 1 });
});
