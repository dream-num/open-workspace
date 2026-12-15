import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { captureSmtp, mailText, type ReceivedMail } from "./testing-smtp.ts";
import { after, before, test, type TestContext } from "node:test";
import type { MailSenderView, NoticeView, NotificationPage } from "@open-workspace/core/notification";
import { OUTBOUND_MAIL, type OutboundMail } from "@open-workspace/server-core/outbound-mail";
import { installed } from "./modules.ts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, kindGrant, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * The workspace's own mail and administrators' notices through the server as it is put together (K3, the owner's
 * decision of 2026-11-25), on SQLite and PostgreSQL, over HTTP and MCP:
 *
 * - Nothing leaves until the organization's administrators choose how: an invitation then waits for its address, as
 *   before, and a test message is refused with not_configured. Chosen, an SMTP relay (a stand-in here, on this
 *   machine) gets the invitation from no-reply at the organization's primary verified domain, by a task; Admin's state
 *   says when the last message left and why the last one could not.
 * - A notice an administrator writes once reaches a group with the groups it holds, in each reader's list in their own
 *   language, and by mail through the organization's own mail server (the test fixture's stand-in of one); a notice
 *   sent without the bell reaches no list. Each is a declared event and in the audit log; members cannot send one.
 */

const received: ReceivedMail[] = [];
let relay: Awaited<ReturnType<typeof captureSmtp>>;
before(async () => { relay = await captureSmtp(received); });
after(() => relay?.close());

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function workspace(context: TestContext, database: "sqlite" | "postgres", extraModules: string[] = [], hook?: (mail: OutboundMail) => void) {
  received.length = 0;
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: ["files", "drive", "admin", "authorization", "organization", "localization", "notifications", "outbound", "notificationsfixture", ...extraModules].join(","),
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, hook && installed.map(module => module.manifest.id !== "calendar" ? module : { ...module, start(context, services) {
      hook(services.find(OUTBOUND_MAIL)!);
      return module.start(context, services);
    } }));
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const tool = async <T>(name: string, input: object, headers: Headers): Promise<{ isError?: boolean; value: T }> => {
    const result = (await server.mcp("tools/call", { name, arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    return { ...(result.isError ? { isError: true } : {}), value: (result.isError ? result.content[0].text : JSON.parse(result.content[0].text)) as T };
  };
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  /**
   * A tool that reaches outside the workspace, called by an app for its person: the app is asked first, its person
   * confirms signed in, and the same call then runs (AGP-031).
   */
  const confirmed = async <T>(name: string, input: object, headers: Headers, who: Headers, mailed = false): Promise<{ isError?: boolean; value: T }> => {
    const asked = await server.mcp("tools/call", { name, arguments: input }, headers);
    const request = asked.body.result?.structuredContent?.detail?.request as { id: string } | undefined;
    assert.ok(asked.body.result?.isError && request, `${name} was not asked about first: ${JSON.stringify(asked.body)}`);
    // Where the organization's mail goes through the relay, the person is told by mail too, with the link that decides
    // it: that mail leaves first, so that what this test reads of the relay afterwards is the act's alone.
    if (mailed) await until(() => received, (mail) => mail.some((entry) => /asks you to confirm an act/.test(entry.data) && entry.data.includes("Auto-Submitted")));
    await ok("workspace.request.decide", { id: request.id, decision: "approve" }, who);
    return tool<T>(name, input, headers);
  };
  const hedy = await server.person("hedy", "owner");
  const versions = new Map<string, number>();
  const set = async (key: string, value: unknown) => {
    const state = await ok<{ own: { version: number } }>("admin.setting.change", { key, value, expectedVersion: versions.get(key) ?? 0 }, hedy);
    versions.set(key, state.own.version);
  };
  const verify = (domain: string, at: number) => server.database.organization.putDomain({ domain, workspace: "default", verification: "v", addedAt: at, verifiedAt: at });
  // Each test sets the fixture's server as it needs it; it is shared by the process.
  await ok("notificationsfixture.server.offer", { ready: false }, hedy);
  await ok("notificationsfixture.mail.catch", { on: false }, hedy);
  return { ...server, tool, confirmed, ok, hedy, set, verify };
}

async function recipientReservations({ call, ok, verify, set, hedy }: Pick<Awaited<ReturnType<typeof workspace>>, "call" | "ok" | "verify" | "set" | "hedy">) {
  await verify("acme.test", 1000);
  for (const [key, value] of Object.entries({ "outbound.route": "smtp", "outbound.smtp.host": "127.0.0.1",
    "outbound.smtp.port": relay.port, "outbound.smtp.security": "none" })) await set(key, value);
  const date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10), weekday = new Date(date).getUTCDay() || 7;
  const calendar = "primary:hedy", title = "Private review";
  const { id } = await ok<{ id: string }>("calendar.appointment.create", { calendar, settings: { title, timeZone: "UTC", durationMinutes: 30,
    minimumLeadMinutes: 0, advanceDays: 14, bufferMinutes: 0, windows: [{ weekday, startMinute: 540, endMinute: 660 }] } }, hedy);
  const { publicId, version } = await ok<{ publicId: string; version: number }>("calendar.appointment.publish", { calendar, id, expectedVersion: 1 }, hedy);
  const solveBookingChallenge = async (pageId: string) => {
    const issued = await call("POST", `/workspace-api/bookings/${pageId}/challenge`, {});
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    const match = /What is (\d+) \+ (\d+)\?/.exec(String(issued.body.prompt ?? ""));
    assert.ok(match, String(issued.body.prompt));
    return { nonce: String(issued.body.nonce), token: String(issued.body.token), answer: String(Number(match![1]) + Number(match![2])) };
  };
  const reserve = async (hour: string, email: string) => {
    const challenge = await solveBookingChallenge(publicId);
    const result = await call("POST", `/workspace-api/bookings/${publicId}`, { requestId: randomUUID(), expectedVersion: version,
      start: `${date}T${hour}:00Z`, name: "Recipient", email, challenge });
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.body).sort(), ["end", "start", "timeZone", "title"]);
    const mail = await until(() => received.filter(m => m.to === email)
      .map(m => mailText(m.data)).find(text => text.includes(hour)), Boolean);
    const booking = /#\/calendar\/booking\/([a-f0-9-]{36})/.exec(mail!)?.[1], token = /#\/bookings\/manage\/([\w-]{43})/.exec(mail!)?.[1];
    assert.ok(booking && token);
    return { booking, token, managed: { ...result.body, cancelled: false } };
  };
  return reserve;
}

for (const database of ["sqlite", "postgres"] as const) {
test(database + ": appointment answers stay private and only active reservations send due reminder emails", async t => {
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const { call, ok, verify, set, hedy, database: store } = await workspace(t, database, ["calendar", "todos"]);
  await verify("acme.test", 1000);
  for (const [key, value] of Object.entries({ "outbound.route": "smtp", "outbound.smtp.host": "127.0.0.1",
    "outbound.smtp.port": relay.port, "outbound.smtp.security": "none" })) await set(key, value);
  const calendar = "primary:hedy", date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
  const settings = { title: "Interview", conferencing: "none", timeZone: "UTC", durationMinutes: 30, minimumLeadMinutes: 0, advanceDays: 14,
    bufferMinutes: 0, windows: [], adjustments: [{ date, periods: [{ startMinute: 540, endMinute: 600 }, { startMinute: 660, endMinute: 690 }] }],
    questions: [{ id: "topic", type: "text", required: true, label: "What topic?" }],
    descriptionLines: [{ runs: [{ text: "Guide", href: "https://example.test/guide" }] }], reminderMinutes: [1440, 10, 0] };
  const { id } = await ok<{ id: string }>("calendar.appointment.create", { calendar, settings }, hedy);
  const { publicId, version } = await ok<{ publicId: string; version: number }>("calendar.appointment.publish", { calendar, id, expectedVersion: 1 }, hedy);
  const path = `/workspace-api/bookings/${publicId}`;
  const submit = async (body: object) => {
    const { body: challenge } = await call("POST", path + "/challenge", {});
    const [, a, b] = /What is (\d+) \+ (\d+)\?/.exec(String(challenge.prompt))!;
    return call("POST", path, { ...body, challenge: { nonce: challenge.nonce, token: challenge.token, answer: String(+a + +b) } });
  };
  const start = `${date}T09:00:00Z`, email = "interview@example.test";
  const input = { requestId: randomUUID(), expectedVersion: version, start, name: "Visitor", email };
  const answers = [{ id: "topic", value: "Private draft" }];
  for (const invalid of [[], [{ id: "other", value: "x" }], [{ id: "topic", value: "  " }], [...answers, ...answers]]) {
    assert.equal((await submit({ ...input, answers: invalid })).status, 400);
  }
  const first = await submit({ ...input, answers });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual((await submit({ ...input, answers })).body, first.body);
  assert.equal((await submit({ ...input, answers: [{ id: "topic", value: "Different" }] })).status, 409);
  const page = (await call("GET", path + `?date=${date}&timeZone=UTC`)).body;
  assert.deepEqual(page.questions, settings.questions);
  assert.doesNotMatch(JSON.stringify([first.body, page]), /Private draft|reminderMinutes|adjustments/);
  const other = "cancelled@example.test";
  assert.equal((await submit({ ...input, answers, requestId: randomUUID(), start: `${date}T09:30:00Z`, email: other })).status, 200);
  const delayed = "delayed@example.test";
  const lateStart = `${date}T11:00:00Z`;
  assert.equal((await submit({ ...input, answers, requestId: randomUUID(), start: lateStart, email: delayed })).status, 200);
  const mail = await until(() => received.find(m => m.to === other), Boolean);
  const text = mailText(mail!.data);
  assert.match(text, /Guide \(https:\/\/example.test\/guide\)/);
  const token = /#\/bookings\/manage\/([\w-]{43})/.exec(text)![1];
  assert.equal((await call("POST", "/workspace-api/bookings/manage/cancel", { token })).status, 200);
  const reminders = () => received.filter(m => mailText(m.data).includes("Appointment reminder"));
  const jobs = async () => (await store.work.tasks.list({ workspace: "default", limit: 100 })).filter(task => task.kind === "calendar.booking.remind");
  const pending = await jobs();
  assert.equal(pending.length, 9);
  assert.doesNotMatch(JSON.stringify(pending.map(task => task.input)), /example.test|Private draft/);
  assert.equal(Math.min(...pending.map(task => task.runAfter)), Date.parse(start) - 86_400_000);
  for (const [minutes, count] of [[1440, 1], [10, 2], [0, 3]]) {
    offset = Date.parse(start) - minutes * 60_000 - realNow();
    await until(reminders, rows => rows.filter(m => m.to === email).length >= count);
    assert.equal(reminders().filter(m => m.to === email).length, count);
  }
  // The worker missed the ten-minute and at-start deadlines for the later appointment.
  await until(reminders, rows => rows.some(m => m.to === delayed));
  offset = Date.parse(lateStart) + 5 * 60_000 - realNow();
  await until(jobs, rows => rows.every(row => row.state === "done"));
  assert.deepEqual(reminders().map(m => m.to).sort(), [delayed, email, email, email]);
});

test(database + ": racing anonymous booking pages commit one real meeting, private event and SMTP confirmation per slot", async t => {
  let refuseQueue = false, holdRoute = false;
  let reached!: () => void, release!: () => void;
  const preparing = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const { call, ok, hedy, set, verify, person, app, capability, confirmed, database: store } = await workspace(t, database, ["calendar", "todos", "rtc", "meet"], port => {
    const prepare = port.prepare!.bind(port);
    port.prepare = async workspace => {
      const queue = await prepare(workspace);
      if (holdRoute) { holdRoute = false; reached(); await released; }
      return async (message: Parameters<typeof queue>[0]) => {
        if (refuseQueue) throw new Error("The queue could not accept the message");
        await queue(message);
      };
    };
  });
  const date = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10), weekday = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
  const calendar = "primary:hedy";
  const makePage = async (from: number, title: string) => {
    const settings = { title, includeInvitation: true, timeZone: "UTC", durationMinutes: 30, minimumLeadMinutes: 0, advanceDays: 14, bufferMinutes: 0,
      windows: [{ weekday, startMinute: from, endMinute: 720 }] };
    const { id } = await ok<{ id: string }>("calendar.appointment.create", { calendar, settings }, hedy);
    return (await ok<{ publicId: string }>("calendar.appointment.publish", { calendar, id, expectedVersion: 1 }, hedy)).publicId;
  };
  const pages = [await makePage(540, "Office hours"), await makePage(555, "Conversation")];
  const requests = ["09:00", "09:15"].map((at, i) => ({ requestId: randomUUID(), expectedVersion: 2, start: `${date}T${at}:00Z`, name: `Guest ${i}`, email: `guest${i}@example.test` }));
  const reserve = async (page: string, input: object) => {
    const issued = await call("POST", `/workspace-api/bookings/${page}/challenge`, {});
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    const match = /What is (\d+) \+ (\d+)\?/.exec(String(issued.body.prompt ?? ""));
    assert.ok(match, String(issued.body.prompt));
    const challenge = { nonce: String(issued.body.nonce), token: String(issued.body.token), answer: String(Number(match![1]) + Number(match![2])) };
    return call("POST", `/workspace-api/bookings/${page}`, { ...input, challenge });
  };
  assert.equal((await reserve(pages[0], requests[0])).status, 503);
  await verify("acme.test", 1000);
  await set("outbound.route", "smtp");
  await set("outbound.smtp.host", "127.0.0.1");
  await set("outbound.smtp.port", relay.port);
  await set("outbound.smtp.security", "none");
  const meetingsMade = async () => (await store.work.outbox.list({ workspace: "default", type: "meet.meeting.created", limit: 50 })).length;
  const createdEvents = async () => (await store.work.outbox.list({ workspace: "default", type: "calendar.event.created", limit: 50 })).length;
  const deliveries = async () => (await store.work.tasks.list({ workspace: "default", limit: 100 })).filter(task => task.kind === "outbound.message.send");
  holdRoute = true;
  const held = reserve(pages[0], requests[0]);
  try {
    await preparing;
    await ok("workspace.module.turn", { module: "calendar", on: false }, hedy);
  } finally { release(); }
  assert.equal((await held).status, 404);
  await ok("workspace.module.turn", { module: "calendar", on: true }, hedy);
  assert.deepEqual([await meetingsMade(), await createdEvents(), (await deliveries()).length], [0, 0, 0]);
  refuseQueue = true;
  assert.equal((await reserve(pages[0], requests[0])).status, 503);
  refuseQueue = false;
  assert.deepEqual([await meetingsMade(), await createdEvents(), (await deliveries()).length], [0, 0, 0]);
  assert.deepEqual(await ok("meet.meeting.list", {}, hedy), { meetings: [] });
  const response = await Promise.all(pages.map((page, i) => reserve(page, requests[i])));
  assert.deepEqual(response.map(r => r.status).sort(), [200, 409], JSON.stringify(response));
  const won = response.findIndex(r => r.status === 200), guest = requests[won];
  const retry = await reserve(pages[won], guest);
  assert.deepEqual([retry.status, retry.body], [200, response[won].body]);
  assert.equal((await reserve(pages[won], { ...guest, email: "different@example.test" })).status, 409);
  const actual = await until(() => received.filter(m => m.to.startsWith("guest")), messages => messages.length > 0);
  assert.deepEqual(actual.map(m => [m.from, m.to]), [["no-reply@acme.test", guest.email]]);
  assert.deepEqual([await meetingsMade(), await createdEvents(), (await deliveries()).length], [1, 1, 1]);
  const text = mailText(actual[0].data), code = /#\/meet\/([a-z]{3}-[a-z]{4}-[a-z]{3})/.exec(text)?.[1];
  assert.ok(code, text);
  assert.match(text, /#\/bookings\/manage\/[A-Za-z0-9_-]{43}/);
  const { meeting } = await ok<{ meeting: { id: string; host: { id: string }; start: number } }>("meet.meeting.get", { code }, hedy);
  assert.deepEqual([meeting.host.id, meeting.start], ["hedy", Date.parse(guest.start)]);
  const { occurrences } = await ok<{ occurrences: { event: string }[] }>("calendar.event.list", { calendars: [calendar], from: `${date}T00:00:00Z`, to: `${date}T23:59:59Z`, timeZone: "UTC" }, hedy);
  assert.equal(occurrences.length, 1);
  const event = await ok<{ description: string; attachments: object[]; visibility: string }>("calendar.event.get", { event: occurrences[0].event }, hedy);
  assert.deepEqual([event.description, event.attachments, event.visibility], [`${guest.name} <${guest.email}>`, [{ type: "meet.meeting", id: meeting.id }], "private"]);
  const proposed = await ok<{ id: string }>("todos.item.create", { title: "Personal focus time" }, hedy);
  await ok("todos.item.schedule", { item: proposed.id, start: `${date}T11:00`, end: `${date}T11:30`, timeZone: "UTC" }, hedy);
  assert.equal((await reserve(pages[0], { ...guest, requestId: randomUUID(), start: `${date}T11:00:00Z` })).status, 409);
  const token = /#\/bookings\/manage\/([A-Za-z0-9_-]{43})/.exec(text)![1];
  const manage = (action: string, token: string) => call("POST", `/workspace-api/bookings/manage/${action}`, { token });
  assert.deepEqual((await manage("get", token)).body, { ...retry.body, cancelled: false, publicId: pages[won], name: guest.name, email: guest.email, meetingCode: code });
  const second = { ...guest, requestId: randomUUID(), email: "other@example.test", start: `${date}T10:30:00Z` };
  const visitor = await person("guest-agent-owner", "member");
  const createGrant = kindGrant("calendar.bookingpage", "create");
  const assistant = await app("Guest booking assistant", visitor, { items: [{ ...createGrant, resource: { ...createGrant.resource, id: pages[0] } }] });
  const booking = { publicId: pages[0], booking: second };
  assert.equal((await capability("calendar.appointment.reserve", { ...booking, publicId: pages[1] }, assistant.headers)).status, 403);
  const made = await confirmed("calendar_appointment_reserve", booking, assistant.headers, visitor, true);
  assert.ok(!made.isError, JSON.stringify(made.value));
  assert.deepEqual(Object.keys(made.value as object).sort(), ["end", "start", "timeZone", "title"]);
  assert.deepEqual(await ok("calendar.appointment.reserve", booking, visitor), made.value);
  assert.deepEqual((await reserve(pages[0], second)).body, made.value);
  const another = await until(() => received.find(mail => mail.to === second.email), mail => Boolean(mail));
  const otherToken = /#\/bookings\/manage\/([A-Za-z0-9_-]{43})/.exec(mailText(another!.data))![1];
  assert.notEqual(token, otherToken);
  assert.equal((await manage("cancel", "x".repeat(43))).status, 404);
  assert.equal((await manage("cancel", token)).body.cancelled, true);
  assert.equal((await manage("cancel", token)).body.cancelled, true);
  assert.equal((await manage("get", otherToken)).body.cancelled, false);
  assert.equal((await capability("meet.meeting.get", { code }, hedy)).status, 404);
  assert.deepEqual((await manage("get", token)).body, { ...retry.body, cancelled: true, publicId: pages[won] });
  const after = await ok<{ occurrences: { start: string }[] }>("calendar.event.list", { calendars: [calendar], from: `${date}T00:00:00Z`, to: `${date}T23:59:59Z`, timeZone: "UTC" }, hedy);
  assert.deepEqual(after.occurrences.map(o => o.start), [`${date}T10:30:00.000Z`]);
  assert.equal((await reserve(pages[won], guest)).status, 409);
  const sameSlot = await Promise.all(requests.map(input => reserve(pages[0], { ...input, requestId: randomUUID(), start: `${date}T09:00:00Z` })));
  assert.deepEqual(sameSlot.map(r => r.status).sort(), [200, 409]);
  const approvals = received.filter(message => message.to === "guest-agent-owner@example.com" && /asks you to confirm an act/.test(message.data));
  assert.equal(approvals.length, 1);
  const bookingMail = await until(() => received.filter(message => [requests[0].email, requests[1].email, second.email].includes(message.to)), messages => messages.length >= 4);
  assert.equal(bookingMail.length, 4);
  assert.deepEqual([await meetingsMade(), await createdEvents(), (await deliveries()).length], [3, 3, 5]);
});

test(database + ": only a currently verified booking recipient can cancel over HTTP and MCP", async t => {
  const { call, ok, capability, app, hedy, person, organization, mcp, confirmed, set, verify, tool, database: store } =
    await workspace(t, database, ["calendar", "todos", "rtc", "meet"]);
  const recipient = await person("recipient", "member"), email = "recipient@example.com";
  const setAddress = (address: string, verified: boolean) =>
    store.accounts.putUser({ id: "recipient", name: "Recipient", email: address }, Date.now(), verified);
  const reserve = await recipientReservations({ call, ok, verify, set, hedy });
  const first = await reserve("09:00", email), second = await reserve("10:00", email);
  const input = { booking: first.booking }, grant = kindGrant("calendar.booking", "read", "delete");
  const client = await app("Recipient's assistant", recipient, { items: [{ ...grant, resource: { ...grant.resource, id: first.booking } }] });
  const read = (credentials: Headers) => capability("calendar.booking.get", input, credentials);
  const write = (credentials: Headers) => capability("calendar.booking.cancel", input, credentials);
  const guest = (action: string) => call("POST", "/workspace-api/bookings/manage/" + action, { token: first.token });
  assert.deepEqual(await ok("calendar.booking.get", input, recipient), first.managed);
  assert.deepEqual((await tool("calendar_booking_get", input, client.headers)).value, first.managed);
  assert.equal((await capability("calendar.booking.get", { booking: second.booking }, client.headers)).status, 403);
  assert.equal((await tool("calendar_booking_get", { booking: second.booking }, client.headers)).isError, true);
  for (const request of [read, write]) assert.equal((await request(hedy)).status, 404);
  await organization("other", "Other");
  await store.organization.putMember("other", "recipient", "owner", "active", "test", Date.now());
  const foreign = await app("Other workspace", recipient, { items: [grant] }, "other");
  assert.equal((await read(foreign.headers)).status, 404);
  for (const [address, verified] of [[email, false], ["changed@example.com", true]] as const) {
    await setAddress(address, verified);
    for (const request of [read, write]) {
      const denied = await request(recipient);
      assert.equal(denied.status, 404, JSON.stringify(denied.body));
      assert.equal(JSON.stringify(denied.body).includes(first.managed.title), false);
    }
    assert.equal((await tool("calendar_booking_get", input, client.headers)).isError, true);
    assert.equal((await guest("get")).body.cancelled, false);
  }
  await setAddress(email, true);
  const waiting = await app("Recipient's approval in progress", recipient, { items: [{ ...grant, resource: { ...grant.resource, id: first.booking } }] });
  const asked = await mcp("tools/call", { name: "calendar_booking_cancel", arguments: input }, waiting.headers);
  const request = asked.body.result.structuredContent.detail.request;
  assert.ok(request?.id);
  await setAddress(email, false);
  await ok("workspace.request.decide", { id: request.id, decision: "approve" }, recipient);
  const denied = await tool("calendar_booking_cancel", input, waiting.headers);
  assert.equal(denied.isError, true);
  assert.equal(JSON.stringify(denied.value).includes(first.managed.title), false);
  assert.equal((await guest("get")).body.cancelled, false, "a pending program approval cannot stand in for current address verification");
  await setAddress(email, true);
  const consented = await confirmed("calendar_booking_cancel", input, client.headers, recipient);
  assert.deepEqual(consented.value, { ...first.managed, cancelled: true });
  assert.deepEqual((await guest("cancel")).body, consented.value);
  const key = { ...recipient, "idempotency-key": randomUUID() };
  assert.deepEqual((await write(key)).body, consented.value);
  assert.deepEqual((await write(key)).body, consented.value);
  await setAddress("changed@example.com", true);
  assert.equal((await write(key)).status, 404, "a saved receipt must not outlive verified ownership");
  assert.equal((await tool("calendar_booking_get", input, client.headers)).isError, true);
  await setAddress(email, true);
  const race = await Promise.all([
    capability("calendar.booking.cancel", { booking: second.booking }, recipient),
    call("POST", "/workspace-api/bookings/manage/cancel", { token: second.token }),
  ]);
  assert.deepEqual(race.map(result => [result.status, result.body.cancelled]), [[200, true], [200, true]]);
  const deleted = await store.work.outbox.list({ type: "calendar.event.deleted", workspace: "default", limit: 20 });
  assert.equal(deleted.length, 2, "one deletion per booking, through either cancellation path");
});

test(database + ": the recipient's configured Copilot proposes the exact booking cancellation without seeing its guest credential", async t => {
  const s = await workspace(t, database, ["calendar", "todos", "rtc", "meet", "models", "copilot"]);
  const { hedy, ok, capability, call } = s;
  const recipient = await s.person("recipient", "member");
  const reserve = await recipientReservations(s);
  const booking = await reserve("09:00", "recipient@example.com");
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const model = await startModelStub();
  t.after(() => model.close());
  await s.database.accounts.addAdministrator("hedy@example.com", Date.now());
  await s.database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const { id } = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Booking assistant", address: model.url, key: model.key }, hedy);
  await ok("models.connection.test", { id }, hedy);
  await ok("models.default.set", { kind: "chat", model: { connection: id, model: "gpt-4.1" } }, hedy);
  await turnOnWithDefaults((action, input) => capability(action, input, hedy));
  const target = { booking: booking.booking };
  const responses = [
    { toolCalls: [{ name: "calendar_booking_get", arguments: target }] },
    { toolCalls: [{ name: "calendar_booking_cancel", arguments: target }] },
    { text: "The appointment is cancelled." },
  ];
  const scripted = await fetch(new URL("/stub/script", model.url), { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }) });
  assert.equal(scripted.status, 200);
  const { id: run } = await ok<{ id: string }>("copilot.run.start", { prompt: `Please check and cancel my Calendar booking ${booking.booking}.` }, recipient);
  interface Run { state: string; ask?: { id: string }; steps: { capability: string; outcome: string }[] }
  const read = async () => (await ok<{ run: Run }>("copilot.run.read", { id: run }, recipient)).run;
  const waiting = await until(read, view => ["waiting", "failed", "done"].includes(view.state));
  assert.equal(waiting.state, "waiting", JSON.stringify(waiting));
  assert.ok(waiting.ask?.id);
  const request = await ok<{ capability?: string; input?: object }>("workspace.request.get", { id: waiting.ask.id }, recipient);
  assert.deepEqual([request.capability, request.input], ["calendar.booking.cancel", target]);
  const guest = () => call("POST", "/workspace-api/bookings/manage/get", { token: booking.token });
  assert.equal((await guest()).body.cancelled, false);
  await ok("workspace.request.decide", { id: waiting.ask.id, decision: "approve" }, recipient);
  const final = await until(read, view => ["failed", "done"].includes(view.state));
  assert.equal(final.state, "done", JSON.stringify(final));
  assert.deepEqual(final.steps.map(step => [step.capability, step.outcome]), [["calendar.booking.get", "done"], ["calendar.booking.cancel", "done"]]);
  assert.equal((await guest()).body.cancelled, true);
  const deleted = await s.database.work.outbox.list({ workspace: "default", type: "calendar.event.deleted", limit: 10 });
  assert.equal(deleted.length, 1);
  const recorded = await (await fetch(new URL("/stub/requests", model.url))).json() as { path: string; tools?: string[]; messages?: unknown[] }[];
  const modelInputs = recorded.filter(row => row.path === "/v1/chat/completions");
  assert.ok(modelInputs.some(row => row.tools?.includes("calendar_booking_get") && row.tools.includes("calendar_booking_cancel")));
  assert.ok(modelInputs.some(row => JSON.stringify(row.messages).includes(booking.booking)));
  assert.equal(JSON.stringify(modelInputs).includes(booking.token), false);
  assert.equal(JSON.stringify(modelInputs).includes("/bookings/manage/"), false);
});

test(database + ": the workspace's own mail leaves only as the organization chose, by a task, from its primary domain, over HTTP and MCP", async (context) => {
  const { tool, confirmed, ok, capability, person, app, hedy, set, verify, database: store } = await workspace(context, database);
  const bob = await person("bob", "member");

  // Nothing chosen: Admin says so and why, a test is refused, and an invitation waits for its address as before.
  let view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.route, view.state, view.from], ["off", "not_configured", undefined]);
  assert.match(view.reason!, /No way to send is chosen/);
  const refused = await capability("outbound.message.test", { to: "hedy@example.com" }, hedy);
  assert.equal(refused.body.code, "not_configured", JSON.stringify(refused.body));
  const waiting = await ok<{ link?: string }>("organization.invitation.create", { email: "first@example.com" }, hedy);
  assert.equal(waiting.link, undefined);
  // How the organization's mail leaves is its administrators' to see.
  assert.equal((await capability("outbound.sender.get", {}, bob)).status, 403);

  // Two domains verified: the first is the primary one, and the mail is from no-reply there, under the organization's name.
  await verify("acme.test", 1_000);
  await verify("acme.example", 2_000);
  await set("outbound.route", "smtp");
  await set("outbound.smtp.host", "127.0.0.1");
  await set("outbound.smtp.port", relay.port);
  await set("outbound.smtp.security", "none");
  await set("outbound.smtp.user", "relay@acme.test");
  await set("outbound.smtp.password", "app-password");
  view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.state, view.from?.address, view.from?.addressFrom, view.domains, view.verified], ["ready", "no-reply@acme.test", "domain", ["acme.test", "acme.example"], true]);
  assert.equal(view.smtp.password, true);
  assert.equal(JSON.stringify(view).includes("app-password"), false);
  assert.deepEqual(view.records.find((record) => record.purpose === "dmarc"), { purpose: "dmarc", type: "TXT", name: "_dmarc.acme.test", value: "v=DMARC1; p=none; rua=mailto:dmarc-reports@acme.test" });

  // An invitation now leaves by mail, through a task, with its single-use link.
  await ok("organization.invitation.create", { email: "newcomer@example.com" }, hedy);
  const [invited] = await until(() => received, (mail) => mail.length >= 1);
  assert.deepEqual([invited.from, invited.to], ["no-reply@acme.test", "newcomer@example.com"]);
  assert.match(mailText(invited.data), /\/#\/join\/[A-Za-z0-9_-]{20,}/);
  assert.match(invited.data, /^From: ".+" <no-reply@acme\.test>$/m);

  // Over MCP, once the organization opens administration to apps: the state, and a test to an address that is refused.
  const administrator = await app("Hedy's administration client", hedy, "read write administer");
  assert.equal((await tool("outbound_sender_get", {}, administrator.headers)).isError, true);
  await set("workspace.mcpAdministration", true);
  const tested = await confirmed<{ task: string; from: string }>("outbound_message_test", { to: "nobody@refused.test" }, administrator.headers, hedy, true);
  assert.equal(tested.isError, undefined, JSON.stringify(tested.value));
  assert.equal(tested.value.from, "no-reply@acme.test");
  const failing = await until(() => tool<MailSenderView>("outbound_sender_get", {}, administrator.headers), (answer) => answer.value.state === "failing");
  assert.match(failing.value.lastFailure!.reason, /550 5\.1\.1 no such user/);
  // A test that reaches the relay makes it ready again.
  await ok("outbound.message.test", { to: "hedy@example.com" }, hedy);
  const isTest = (entry: ReceivedMail) => entry.to === "hedy@example.com" && /^Subject: Test message from /m.test(entry.data);
  assert.ok((await until(() => received, (mail) => mail.some(isTest))).some(isTest));
  await until(() => ok<MailSenderView>("outbound.sender.get", {}, hedy), (answer) => answer.state === "ready" && answer.lastSent !== undefined);

  // Every message is a declared event without its words, and in the audit log.
  const events = await store.work.outbox.list({ workspace: "default", limit: 100 });
  const sent = events.filter((event) => event.type === "outbound.message.sent");
  assert.ok(sent.length >= 2);
  assert.ok(events.some((event) => event.type === "outbound.message.failed" && (event.data as { final: boolean }).final));
  assert.equal(JSON.stringify(sent).includes("join"), false);
  const audited = await store.work.audit.list({ workspace: "default", capability: "outbound.message.send", limit: 20 });
  assert.ok(audited.some((record) => record.outcome === "done") && audited.some((record) => record.outcome !== "done"));
});

test(database + ": a notice reaches a group in each reader's language, in their list and by mail through the organization's server, over HTTP and MCP", async (context) => {
  const { tool, confirmed, ok, capability, person, app, hedy, set, verify, database: store } = await workspace(context, database);
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");
  const dan = await person("dan", "member");
  await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, bob);
  // Sales holds Bob and the group Support, which holds Carol; Dan is in neither.
  const sales = await ok<{ id: string }>("organization.group.save", { name: "Sales" }, hedy);
  const support = await ok<{ id: string }>("organization.group.save", { name: "Support" }, hedy);
  await ok("organization.group.add", { id: sales.id, kind: "user", member: "bob" }, hedy);
  await ok("organization.group.add", { id: sales.id, kind: "group", member: support.id }, hedy);
  await ok("organization.group.add", { id: support.id, kind: "user", member: "carol" }, hedy);
  // The organization's own mail server, offered by a module (the fixture's stand-in, as Mail offers the native server).
  await verify("acme.test", 1_000);
  await ok("notificationsfixture.server.offer", { ready: true }, hedy);
  await set("outbound.route", "server");
  const view = await ok<MailSenderView>("outbound.sender.get", {}, hedy);
  assert.deepEqual([view.state, view.server.offered, view.server.ready, view.server.host], ["ready", true, true, "mail.example.test"]);
  assert.deepEqual(view.records.map((record) => [record.purpose, record.name, record.value]), [
    ["spf", "acme.test", "v=spf1 a:mail.example.test ~all"],
    ["dkim", "ow._domainkey.acme.test", "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="],
    ["dmarc", "_dmarc.acme.test", "v=DMARC1; p=none; rua=mailto:dmarc-reports@acme.test"],
  ]);

  // Written once, in English, over HTTP; the words around it are each reader's.
  const notice = await ok<NoticeView>("notifications.notice.send", {
    audience: { kind: "group", id: sales.id }, title: "Office closed on Friday", text: "The office is closed on Friday for maintenance.", channels: ["bell", "mail"],
  }, hedy);
  assert.deepEqual([notice.state, notice.audience, notice.channels, notice.author.id], ["sending", { kind: "group", id: sales.id, name: "Sales" }, ["bell", "mail"], "hedy"]);
  const bobs = await until(() => ok<NotificationPage>("notifications.notification.list", {}, bob), (page) => page.notifications.length === 1);
  assert.match(bobs.notifications[0].title, /^.+：Office closed on Friday$/u);
  assert.deepEqual([bobs.notifications[0].app, bobs.notifications[0].body, bobs.unread], ["notices", "The office is closed on Friday for maintenance.", 1]);
  const carols = await until(() => ok<NotificationPage>("notifications.notification.list", {}, carol), (page) => page.notifications.length === 1);
  assert.match(carols.notifications[0].title, /^.+: Office closed on Friday$/);
  assert.equal((await ok<NotificationPage>("notifications.notification.list", {}, dan)).notifications.length, 0);
  // By mail, through the organization's server, from no-reply at its domain, each in its reader's language.
  const mails = await until(() => ok<{ sent: { to: string; subject: string; text: string; language: string; from: { address: string } }[] }>("notificationsfixture.server.list", {}, hedy), (answer) => answer.sent.length >= 2);
  const byAddress = new Map(mails.sent.map((mail) => [mail.to, mail]));
  assert.deepEqual([byAddress.get("bob@example.com")?.language, byAddress.get("carol@example.com")?.language], ["zh-CN", "en-US"]);
  assert.equal(byAddress.get("bob@example.com")?.from.address, "no-reply@acme.test");
  assert.match(byAddress.get("bob@example.com")!.text, /你收到此邮件/);
  const sent = await until(() => ok<{ notices: NoticeView[] }>("notifications.notice.list", {}, hedy), (answer) => answer.notices[0]?.state === "sent");
  assert.equal(sent.notices[0].recipients, 2);

  // Over MCP, by an app Hedy let administer for her: to one person, to their phones only. Nothing shows in Dan's list.
  const assistant = await app("Hedy's assistant", hedy, "read write administer");
  const pushed = await confirmed<NoticeView>("notifications_notice_send", { audience: { kind: "person", id: "dan" }, title: "Your laptop is ready", text: "Collect it at the desk.", channels: ["push"], urgency: "high" }, assistant.headers, hedy);
  assert.equal(pushed.isError, undefined, JSON.stringify(pushed.value));
  assert.deepEqual([pushed.value.audience.name, pushed.value.urgency], ["dan", "high"]);
  const listed = await until(() => tool<{ notices: NoticeView[] }>("notifications_notice_list", { limit: 1 }, assistant.headers), (answer) => answer.value.notices[0]?.state === "sent");
  assert.equal(listed.value.notices[0].recipients, 1);
  assert.deepEqual(await ok("notifications.notification.count", {}, dan), { unread: 0 });

  // Members send none, over either way in; an unknown group is refused before anything is kept.
  assert.equal((await capability("notifications.notice.send", { audience: { kind: "organization" }, title: "Hi", text: "Hi", channels: ["bell"] }, bob)).status, 403);
  const bobsAssistant = await app("Bob's assistant", bob, "read write");
  assert.equal((await tool("notifications_notice_send", { audience: { kind: "organization" }, title: "Hi", text: "Hi", channels: ["bell"] }, bobsAssistant.headers)).isError, true);
  assert.equal((await capability("notifications.notice.list", {}, bob)).status, 403);
  assert.equal((await capability("notifications.notice.send", { audience: { kind: "group", id: "nowhere" }, title: "Hi", text: "Hi", channels: ["bell"] }, hedy)).status, 404);
  assert.equal((await ok<{ notices: NoticeView[] }>("notifications.notice.list", {}, hedy)).notices.length, 2);

  // Declared events, without the words; the commands in the audit log with who sent them.
  const events = await store.work.outbox.list({ workspace: "default", limit: 200 });
  assert.deepEqual(events.filter((event) => event.type === "notifications.notice.created").map((event) => (event.data as { audience: string }).audience).sort(), ["group", "person"]);
  assert.equal(events.filter((event) => event.type === "notifications.notice.sent").length, 2);
  assert.equal(JSON.stringify(events.filter((event) => event.type.startsWith("notifications.notice."))).includes("Friday"), false);
  const audited = await store.work.audit.list({ workspace: "default", capability: "notifications.notice.send", limit: 20 });
  assert.deepEqual(audited.filter((record) => record.outcome === "done").map((record) => record.actor.id), ["hedy", "hedy"]);
});
}
