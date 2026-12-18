import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveContext } from "@open-workspace/intl/context";
import { formatters } from "@open-workspace/intl/format";
import { addDays, epochMilliseconds } from "@open-workspace/intl/time";
import { activityByDay, earliestDate, linkedWork, monthlyBuckets, myTasks, validDates, workWindow, type Activity, type Task } from "./activity.ts";
import { reportDraft } from "./report.ts";
import messages from "./messages.ts";

const entry = (at: number, id: string): Activity => ({
  at, href: "#/file/" + id, title: id, action: "edited", kind: "drive", resource: "drive.file/" + id,
});

test("due dates span the whole local period while history stops at the observation time", () => {
  const now = epochMilliseconds("2026-03-05T17:00:00Z");
  const range = workWindow("America/New_York", now, "week", 1);
  assert.equal(range.days[0].date, "2026-03-02");
  assert.equal(range.end, now + 1);
  assert.equal(range.dueThrough, "2026-03-08");
  const base: Task = { id: "due", owner: { id: "me" }, title: "Check terms", state: "open", overdue: false, due: { date: "2026-03-05" } };
  const rows = myTasks([
    base, base,
    { ...base, id: "done", state: "done", completedBy: "other" },
    { ...base, id: "reopened", completedAt: "2026-03-04T10:00:00Z", overdue: true },
    { ...base, id: "undated", due: undefined },
    { ...base, id: "dismissed", state: "dismissed" },
    { ...base, id: "delegated", assignedTo: { id: "other" } },
    { ...base, id: "start", owner: { id: "other" }, assignedTo: { id: "me" }, due: { date: "2026-03-02" } },
    { ...base, id: "last", due: { date: "2026-03-09", at: "2026-03-09T03:59:59Z" } },
    { ...base, id: "next", due: { date: "2026-03-09", at: "2026-03-09T04:00:00Z" } },
  ], "me", range);
  assert.deepEqual(rows.filter(row => row.inPeriod).map(row => [row.task.id, row.state]), [
    ["start", "pending"], ["due", "pending"], ["done", "done"], ["reopened", "overdue"], ["last", "pending"],
  ]);
  assert.deepEqual(rows.filter(row => !row.inPeriod).map(row => row.task.id), ["next", "undated"]);
  assert.equal(workWindow(range.zone, now, "week", 7).dueThrough, "2026-03-07");
  assert.equal(workWindow(range.zone, now, "month").dueThrough, "2026-03-31");
  assert.equal(workWindow(range.zone, now, "lastMonth").dueThrough, "2026-02-28");
  assert.equal(workWindow(range.zone, now, "seven").dueThrough, "2026-03-05");
  assert.equal(workWindow(range.zone, now, { from: "2026-02-14", through: "2026-02-26" }).dueThrough, "2026-02-26");
});

test("retention windows include today and group long local ranges without merging the same month across years", () => {
  const now = epochMilliseconds("2026-11-12T16:00:00Z");
  for (const [period, count] of [["thirty", 30], ["ninety", 90], ["halfYear", 180], ["year", 365]] as const) {
    const range = workWindow("America/New_York", now, period);
    const first = earliestDate(range.today, count);
    assert.equal(range.days.length, count);
    assert.equal(range.days[0].date, first);
    assert.ok(validDates(first, range.today, range.today, count));
    assert.equal(validDates(addDays(first, -1), range.today, range.today, count), false);
    const summary = activityByDay(range, [entry(range.start, "first"), entry(now, "last")]);
    const months = monthlyBuckets(summary.buckets);
    assert.equal(months.flatMap(row => row.entries).length, 2);
    if (count === 365) {
      assert.equal(months.length, 13);
      assert.equal(months[0].date, "2025-11");
      assert.equal(months[12].date, "2026-11");
    }
  }
});

test("weekly and monthly drafts prioritize verified outcomes, separate open work and exclude activity volume", () => {
  const now = epochMilliseconds("2026-11-12T16:00:00Z");
  const window = workWindow("Asia/Shanghai", now, "week");
  const done = { title: "Quote checked", href: "#/tasks/item/t", resource: "todos.item/t", completedAt: now };
  const open = { title: "Awaiting signature", href: "#/tasks/item/r", resource: "todos.item/r" };
  const recent: Activity[] = [
    { ...done, kind: "tasks", action: "completed", at: now },
    { ...open, kind: "tasks", action: "completed", at: now },
    entry(now, "quote"), entry(now, "unrelated"),
    { title: "Private subject", href: "#/mail/example", resource: "mail.message/a", kind: "mail", action: "received", at: now },
  ];
  for (const kind of ["weekly", "monthly"]) {
    const draft = reportDraft(kind, { window, recent }, {
      tasks: { rows: [open], lookup: new Map([["t", done], ["r", open]]) },
      projects: { rows: [], projects: [{ title: "Renewal", href: "#/projects/p/r", members: 1,
        deliverables: ["drive.file/quote"], resources: ["drive.file/quote", "todos.item/t"] }] },
      approved: { rows: [{ title: "Discount agreed", href: "#/approvals/q", at: now },
        { title: "Old approval", href: "#/approvals/p", at: window.start - 1 }] },
    }, [], key => messages[key as keyof typeof messages]);
    assert.match(draft, /Discount agreed · #\/approvals\/q/);
    assert.match(draft, /Renewal · Quote checked · #\/tasks\/item\/t/);
    assert.ok(draft.indexOf("Discount agreed") < draft.indexOf("Quote checked"));
    assert.ok(draft.indexOf("Quote checked") < draft.indexOf("#/file/quote"));
    assert.ok(draft.indexOf("Awaiting signature") > draft.indexOf(messages["workbench.report.pendingNow"]));
    assert.doesNotMatch(draft, /Private subject|Old approval|unrelated|Mail in and out/);
    const unverified = reportDraft(kind, { window, recent }, {}, [], key => messages[key as keyof typeof messages]);
    assert.ok(unverified.includes(messages["workbench.report.unconfirmed"]));
  }
});

test("draft dates stay on the local work day when the format region differs from the time zone", () => {
  const timeZone = "America/Los_Angeles";
  const formats = formatters(deriveContext({ uiLocale: "en-US", formatLocale: "en-US-u-nu-arab", timeZone }).context);
  const now = epochMilliseconds("2026-03-09T01:00:00Z");
  const window = workWindow(timeZone, now, "today");
  const draft = reportDraft("weekly", { window, recent: [] }, {
    approved: { rows: [{ title: "Terms approved", href: "#/approvals/terms", at: now }], truncated: true },
  }, [], key => messages[key as keyof typeof messages], formats);
  const day = formats.plainDate("2026-03-08");
  assert.ok(draft.startsWith(messages["workbench.report.weekly"] + " · " + day + "\n"));
  assert.ok(draft.includes("\u0661+\n" + day + " · Terms approved"));
  assert.doesNotMatch(draft, /2026-03-/);
});

test("personal history uses local day boundaries across DST and excludes future records", () => {
  const now = epochMilliseconds("2026-03-09T08:00:00.000Z");
  const range = workWindow("America/New_York", now, "thirty");
  const today = epochMilliseconds("2026-03-09T04:00:00.000Z");
  const yesterday = epochMilliseconds("2026-03-08T05:00:00.000Z");
  const history = [entry(today - 1, "late"), entry(today, "start"), entry(yesterday, "early"),
    entry(now + 1, "later"), entry(now, "now"), entry(range.start - 1, "old")];
  const day = activityByDay(workWindow(range.zone, now, "today"), history);
  assert.deepEqual(day.recent.map(row => row.title), ["now", "start"]);
  const week = activityByDay(workWindow(range.zone, now, "seven"), history, [{ date: "2026-03-08", meetingMinutes: 90, focusMinutes: 30 }]);
  assert.equal(week.buckets.length, 7);
  assert.equal(week.buckets[5].start, yesterday);
  assert.equal(week.buckets[5].insights?.meetingMinutes, 90);
  assert.deepEqual(week.buckets[5].entries.map(row => row.title), ["late", "early"]);
  assert.equal(activityByDay(range, history).recent.length, 4);
});

test("natural ranges follow the user's week start, leap years, year rollovers and the local midnight boundary", () => {
  const now = epochMilliseconds("2024-03-03T17:00:00Z");
  const zone = "Asia/Shanghai";
  assert.equal(workWindow(zone, now, "week", 1).days[0].date, "2024-03-04");
  assert.equal(workWindow(zone, now, "week", 7).days[0].date, "2024-03-03");
  assert.equal(workWindow(zone, now, "lastWeek").days[0].date, "2024-02-26");
  const feb = workWindow(zone, now, "lastMonth");
  assert.equal(feb.days.length, 29);
  assert.equal(feb.end, workWindow(zone, now, "month").start);
  assert.equal(activityByDay(feb, [entry(feb.start, "first"), entry(feb.end, "next")]).recent.length, 1);
  assert.equal(workWindow(zone, epochMilliseconds("2026-01-02T01:00:00Z"), "lastMonth").days[0].date, "2025-12-01");
  assert.equal(validDates("2024-02-30", "2024-03-01", feb.today), false);
  assert.equal(validDates("2024-02-01", "2024-03-05", feb.today), false);
  assert.equal(validDates("2023-01-01", "2024-03-01", feb.today), false);
  const custom = workWindow(zone, now, { from: "2024-02-29", through: "2024-03-01" });
  assert.equal(custom.days.length, 2);
});

test("autosaves and posts coalesce per local day without moving yesterday's work to today", () => {
  const now = epochMilliseconds("2026-05-01T01:00:00Z");
  const range = workWindow("UTC", now, "seven");
  const midnight = range.days[6].start;
  const conversation = (at: number): Activity => ({
    ...entry(at, "room"), resource: "chat.conversation/room", kind: "chat", action: "sent",
  });
  const history: Activity[] = [
    entry(now, "doc"), entry(now - 1, "doc"), { ...entry(midnight, "doc"), action: "created" },
    entry(midnight - 1, "doc"), conversation(midnight - 2), conversation(midnight), conversation(now),
  ];
  const { recent, buckets } = activityByDay(range, history);
  assert.equal(recent.length, 4);
  assert.deepEqual(buckets.slice(-2).map(day => day.entries.map(item => item.action)), [["edited", "sent"], ["created", "sent"]]);
  assert.equal(history[0].action, "edited");
});

test("work by project requires an exact source and multiple revisions only attribute a file once", () => {
  const history = [entry(5, "quote"), entry(8, "contract")];
  const projects = [
    { id: "another", resources: ["chat.conversation/quote"] },
    { id: "renewal", resources: ["drive.file/quote", "drive.file/quote", "drive.file/contract"] },
    { id: "sales", resources: ["drive.file/quote"] },
  ];
  const grouped = linkedWork(projects, history);
  assert.deepEqual(grouped.map(row => [row.project.id, row.entries.map(item => item.title)]), [
    ["renewal", ["contract", "quote"]], ["sales", ["quote"]], ["another", []],
  ]);
  assert.equal(history.length, 2);
});

test("a project shows each occurrence once when it links both a series and its entire calendar", () => {
  const recurring: Activity = {
    kind: "calendar", action: "scheduled", resource: "calendar.event/review", calendar: "calendar.calendar/team",
    at: 100, title: "Weekly review", href: "#/calendar?first",
  };
  const projects = [{ resources: [recurring.calendar!, recurring.resource!] }, { resources: [recurring.calendar!] }];
  const history = [recurring, { ...recurring, at: 200, href: "#/calendar?second" }];
  for (const group of linkedWork(projects, history)) {
    assert.deepEqual(group.entries.map(item => item.at), [200, 100]);
  }
});
