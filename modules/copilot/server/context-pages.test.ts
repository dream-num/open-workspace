import assert from "node:assert/strict";
import { test } from "node:test";
import { filenameQuery, requiresAdminAudit } from "./tool-discovery.ts";
import { pageResults } from "./context-pages.ts";
import { contextRecords, readPage, type ContextSources } from "@open-workspace/server-core/agent-access";
import type { Message } from "@open-workspace/server-core/models";

test("audit log requests are distinct from explicit Drive document tasks", () => {
  assert.ok(requiresAdminAudit("Read the audit logs."));
  assert.ok(requiresAdminAudit("Use admin_audit_list"));
  assert.equal(requiresAdminAudit("Read the audit log CSV from Drive"), false);
  assert.equal(requiresAdminAudit("Summarize delivery activity"), false);
});

test("literal filename searches keep the exact original terms without changing filtered searches", () => {
  assert.equal(filenameQuery('Search filename contains "Contract".'), "Contract");
  assert.equal(filenameQuery("\u6587\u4ef6\u540d\u5305\u542b\u5408\u540c\u7684\u6587\u4ef6"), "\u5408\u540c");
  assert.equal(filenameQuery('Search shared files where filename contains "Contract".'), undefined);
  assert.equal(filenameQuery("Find the latest contract"), undefined);
});

test("a worksheet result keeps the original row number across pages", async () => {
  const sheet = { range: "B20:C22", values: [["x", 1], ["y", 2], ["last", 3]] };
  const source = "result/sheet";
  const sources = { [source]: async () => contextRecords(sheet) };
  const first = await readPage(sources, { source, limit: 2 });
  assert.equal(first.next, 2);
  const last = await readPage(sources, { source, offset: first.next });
  assert.deepEqual(last.items?.map(text => JSON.parse(text)), [{ row: 21, values: ["y", 2] }, { row: 22, values: ["last", 3] }]);
});

test("read pages filter by query and half-open time range before applying offsets", async () => {
  const sources = { history: async () => ["past", "A", "none", "a2", "after"].map((text, at) => ({ at, text })) };
  const input = { source: "history", from: 1, until: 4, query: "a", limit: 1 };
  const result = await readPage(sources, input);
  assert.deepEqual(result, { items: ["A"], next: 1 });
  assert.deepEqual(await readPage(sources, { ...input, offset: result.next }), { items: ["a2"] });
  for (const source of ["constructor", "__proto__", "other"]) assert.ok((await readPage(sources, { source })).error);
});

test("a required sheet page cannot be evicted in favor of a later one", () => {
  const results: Message[] = ["first", "last"].map(id => ({
    role: "tool", content: [{ type: "tool-result", name: "read_workspace_context", id, output: "a".repeat(6000) }],
  }));
  assert.throws(() => pageResults(results, {}, new Set(["first", "last"])), /smaller range/);
});

test("a large tool result can be paged to its last character in its own run only", async () => {
  const output = "Record ".repeat(6000) + "last";
  const messages: Message[] = [{ role: "tool", content: [{ type: "tool-result", name: "read", id: "a", output }] }];
  const sources: ContextSources = {};
  pageResults(messages, sources);
  assert.ok(JSON.stringify(messages).length < 300);
  let text = "";
  let offset: number | undefined = 0;
  do {
    const page = await readPage(sources, { source: "result/a", offset });
    text += page.items!.join("");
    offset = page.next;
  } while (offset !== undefined);
  assert.equal(text, output);
  assert.ok((await readPage({}, { source: "result/a" })).error);
});
