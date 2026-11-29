import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttendanceReport } from "@open-workspace/core/call-attendance";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, almostNothing, suiteDirectories, type Headers } from "./testing.ts";

const directory = suiteDirectories("meet-attendance-");

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an organizer can retrieve the observed attendance of one occurrence after restart", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const variables = { WORKSPACE_MODULES: "organization,authorization,rtc,meet", WORKSPACE_DATA: directory(engine),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) };
  let organizer: Headers, report: AttendanceReport;
  await t.test("track admitted devices, merge overlaps and preserve the attendance boundary", async sub => {
    const app = await accountsServer(sub, variables);
    organizer = await app.person("Organizer", "member");
    const other = await app.person("Second", "member");
    const cohost = await app.person("Co-host", "admin");
    const guest = await app.person("Waiting", "guest");
    const reader = await app.app("Report reader", organizer, "read");
    const writer = await app.app("Report writer", organizer);
    const restricted = await app.app("Unrelated reader", organizer, almostNothing);
    const ok = async (id: string, input: object, who = organizer) => {
      const reply = await app.capability(id, input, who);
      assert.equal(reply.status, 200, id + ": " + JSON.stringify(reply.body));
      return reply.body;
    };
    const { meeting } = await ok("meet.meeting.create", { cohosts: ["Co-host"], access: "trusted", guests: true });
    const join = async (who: Headers, options = {}) => (await ok("meet.session.join", { code: meeting.code, ...options }, who)).join;
    const selection = (call: string) => ({ meeting: meeting.id, call });
    const previous = selection((await join(organizer)).call.id);
    await ok("rtc.call.end", { call: previous.call });
    assert.equal((await ok("meet.attendance.get", previous)).state, "untracked");
    assert.equal((await app.capability("meet.attendance.set", { ...previous, expectedVersion: 0, enabled: true }, organizer)).status, 409);

    const solo = selection((await join(organizer)).call.id);
    await ok("meet.attendance.set", { ...solo, enabled: true, expectedVersion: 0 });
    assert.equal((await join(guest)).admission.outcome, "wait");
    await ok("rtc.call.end", { call: solo.call });
    assert.deepEqual((await ok("meet.attendance.get", solo)).attendees, []);
    assert.equal((await ok("meet.attendance.get", solo)).state, "insufficient");

    const target = selection((await join(organizer)).call.id);
    const enable = { ...target, enabled: true, expectedVersion: 0 };
    const tool = async (name: string, input: object, who: Headers) => {
      const result = (await app.mcp("tools/call", { name, arguments: input }, who)).body.result;
      assert.ok(result && !result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    const [a, b] = await Promise.all([ok("meet.attendance.set", enable), tool("meet_attendance_set", enable, writer.headers)]);
    assert.deepEqual(a, b);
    assert.equal(a.state, "in_progress");
    const pause = await ok("meet.attendance.set", { ...target, enabled: false, expectedVersion: 1 });
    assert.equal(pause.version, 2);
    assert.equal((await app.capability("meet.attendance.set", enable, organizer)).status, 409);
    const untracked = await join(other);
    await ok("rtc.call.leave", { call: target.call, endpoint: untracked.endpoint }, other);
    await ok("meet.attendance.set", { ...target, enabled: true, expectedVersion: 2 });
    const first = await join(other);
    const second = await join(other, { mode: "listen" });
    assert.notEqual(first.endpoint, second.endpoint);
    await ok("rtc.call.leave", { call: target.call, endpoint: first.endpoint }, other);
    await ok("rtc.call.leave", { call: target.call, endpoint: second.endpoint }, other);
    const third = await join(other);
    await ok("rtc.participant.remove", { call: target.call, participant: third.participant });
    const waiting = await join(guest);
    assert.equal(waiting.admission.outcome, "wait");
    await ok("rtc.participant.admit", { call: target.call, participant: waiting.participant, admit: true });
    for (const who of [cohost, other, guest]) {
      for (const name of ["get", "export", "set"]) {
        const reply = await app.capability("meet.attendance." + name, name === "set" ? { ...target, expectedVersion: 3, enabled: false } : target, who);
        assert.ok([403, 404].includes(reply.status), JSON.stringify(reply.body));
      }
    }
    await ok("rtc.call.end", { call: target.call });
    report = await ok("meet.attendance.get", target);
    assert.equal(report.state, "ready");
    assert.deepEqual(await tool("meet_attendance_get", target, reader.headers), report);
    assert.deepEqual(report.attendees.map(row => row.user).sort(), ["Organizer", "Second"]);
    const endpoints = await app.database.rtc.endpoints("default", target.call);
    const at = (id: string) => { const e = endpoints.find(item => item.id === id); assert.ok(e && e.leftAt !== undefined); return { start: e.createdAt, end: e.leftAt }; };
    const start = at(first.endpoint).start, end = at(second.endpoint).end, rejoin = at(third.endpoint);
    assert.deepEqual(report.attendees.find(row => row.user === "Second"),
      { user: "Second", name: "Second", firstJoinedAt: start, lastLeftAt: rejoin.end, durationMs: end - start + rejoin.end - rejoin.start });
    const args = { name: "meet_attendance_export", arguments: target };
    const denied = await app.mcp("tools/call", args, restricted.headers);
    assert.ok(denied.body.result?.isError || denied.body.error);
    const exported = (await app.mcp("tools/call", args, reader.headers)).body.result;
    assert.ok(!exported.isError, JSON.stringify(exported));
    const { csv } = JSON.parse(exported.content[0].text);
    assert.equal(csv, (await ok("meet.attendance.export", target)).csv);
    assert.match(csv, /participant_id,name,first_join_utc,last_exit_utc,duration_ms\r\n/u);
    assert.ok(csv.includes(["Second", "Second", new Date(start).toISOString(), new Date(rejoin.end).toISOString(), end - start + rejoin.end - rejoin.start].join(",")));
    await app.organization("elsewhere", "Elsewhere");
    const outsider = await app.person("Outside", "owner", "elsewhere");
    const missing = await app.capability("meet.attendance.get", target, outsider);
    assert.ok([403, 404].includes(missing.status), JSON.stringify(missing.body));
    assert.equal((await ok("meet.attendance.get", solo)).state, "insufficient");
  });
  await t.test("reopen the same database and workspace with the original session", async sub => {
    const restored = await accountsServer(sub, variables);
    assert.ok(report);
    const answer = await restored.capability("meet.attendance.get", { meeting: report.meeting, call: report.call }, organizer);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, report);
  });
});
