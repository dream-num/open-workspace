import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { deriveContext } from "@open-workspace/intl/context";
import { createTimeService, fixedClock } from "@open-workspace/intl/time";
import { reportFiles, reportWeek, weeklyReport } from "./chat-platform-weekly-report.ts";

const time = createTimeService({ clock: fixedClock("2026-11-09T05:00:00Z") });
const url = "https://workspace.example.test";

test("the reporting week uses the organization's first weekday and local midnights across DST", () => {
  const locale = deriveContext({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "America/New_York" }).context;
  const week = reportWeek(time, "2026-11-08T05:00:00Z", locale);
  assert.deepEqual(week, { first: "2026-11-01", last: "2026-11-07", start: Date.parse("2026-11-01T04:00Z"), end: Date.parse("2026-11-08T05:00Z") });
  assert.equal(reportWeek(time, "2026-11-08T04:59:59Z", locale).first, "2026-10-25");
});

for (const language of ["en-US", "zh-CN"]) {
  test(language + " reports the newest ten as links or plain names, qualifies the totals and keeps a quiet week to one line", async () => {
    const locale = deriveContext({ uiLocale: language, formatLocale: language, timeZone: "America/New_York", firstDayOfWeek: 1 }).context;
    const week = reportWeek(time, time.now(), locale);
    const files = Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: "File " + i, createdAt: week.start + i, modifiedAt: week.start + i }));
    const summary = language === "en-US" ? "Weekly report, Nov 2, 2026–Nov 8, 2026. Files added: 11. Files changed: 1."
      : "每周报告（2026年11月2日至2026年11月8日）：新增 11 个文件，修改 1 个文件。";
    const changes = [...files,
      { id: "a/b", name: "Old\nfile", createdAt: week.start - 1, modifiedAt: week.end - 1 },
      { id: "later", name: "Edited later", createdAt: week.start + 20, modifiedAt: week.end },
      { id: "next", name: "Next week", createdAt: week.end, modifiedAt: week.end },
      { id: "old", name: "Old", createdAt: 0, modifiedAt: week.start - 1 },
    ];
    const links = [{ text: "Old file", url: url + "/d/a%2Fb" }, { text: "Edited later", url: url + "/d/later" },
      ...files.slice(2).reverse().map(file => ({ text: file.name, url: url + "/d/" + file.id }))];
    const more = language === "en-US" ? "and 2 more" : "另有 2 个文件";
    const note = language === "en-US" ? "This report lists files still here that were added or changed during the week." : "本报告仅列出该周新增或修改且仍在此处的文件。";
    assert.deepEqual(await weeklyReport(changes, week, locale, true, url), { text: [summary, more, note].join("\n"), links });
    assert.deepEqual(await weeklyReport(changes, week, locale, false, url), { text: [summary, ...links.map(link => link.text), more, note].join("\n") });
    const quiet = language === "en-US" ? "Weekly report, Nov 2, 2026–Nov 8, 2026. None of the files still here were added or changed that week."
      : "每周报告（2026年11月2日至2026年11月8日）：现有文件中，没有在该周新增或修改的文件。";
    assert.deepEqual(await weeklyReport([], week, locale, true), { text: quiet });
  });
}

test("a nonempty report needs a configured HTTPS workspace address for links", async () => {
  const locale = deriveContext({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "UTC" }).context;
  const week = reportWeek(time, time.now(), locale);
  const files = [{ id: "doc", name: "Notes", createdAt: week.start, modifiedAt: week.start }];
  for (const address of [undefined, "http://workspace.example.test"]) {
    await assert.rejects(weeklyReport(files, week, locale, true, address), { code: "not_configured" });
  }
});

test("only readable file metadata in the admitted source reaches the report", async () => {
  const folder = (id: string, parentId: string | null): WorkspaceFile => ({ id, name: id, parentId, kind: "folder", createdAt: 1, modifiedAt: 2 });
  const file = (id: string, parentId: string): WorkspaceFile => ({ ...folder(id, parentId), kind: "doc", preview: "private content" });
  const visible = [folder("root", null), folder("nested", "root"), file("shown", "nested"), file("protected", "root"),
    file("moved", "nested"), file("outside", "elsewhere"), { ...file("old", "root"), modifiedAt: 1 }];
  const caller = { workspace: "org", user: "reporter" };
  const lookedUp: string[] = [];
  const documents: Parameters<typeof reportFiles>[3] = {
    async allowed(as, id, action) {
      assert.deepEqual([as, action], [caller, "read"]);
      return id !== "protected";
    },
    async find(as, id) {
      assert.equal(as, caller);
      lookedUp.push(id);
      return id === "moved" ? file(id, "elsewhere") : visible.find(entry => entry.id === id);
    },
  };
  assert.equal(await reportFiles(visible, "unknown", 2, documents, caller), undefined);
  assert.equal(await reportFiles(visible, "shown", 2, documents, caller), undefined);
  assert.equal(await reportFiles(visible, "root", 2, { ...documents, allowed: async () => false }, caller), undefined);
  assert.deepEqual(lookedUp, []);
  assert.deepEqual(await reportFiles(visible, "root", 2, documents, caller), [{ id: "shown", name: "shown", createdAt: 1, modifiedAt: 2 }]);
  assert.deepEqual(lookedUp, ["shown", "protected", "moved"]);
});
