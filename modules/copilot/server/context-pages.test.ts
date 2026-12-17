import assert from "node:assert/strict";
import { test } from "node:test";
import { pageResults } from "./context-pages.ts";
import { readPage, type ContextSources } from "@open-workspace/server-core/agent-access";
import type { Message } from "@open-workspace/server-core/models";

test("read pages filter by query and half-open time range before applying offsets", async () => {
  const sources = { history: async () => ["past", "A", "none", "a2", "after"].map((text, at) => ({ at, text })) };
  const input = { source: "history", from: 1, until: 4, query: "a", limit: 1 };
  const result = await readPage(sources, input);
  assert.deepEqual(result, { items: ["A"], next: 1 });
  assert.deepEqual(await readPage(sources, { ...input, offset: result.next }), { items: ["a2"] });
  for (const source of ["constructor", "__proto__", "other"]) assert.ok((await readPage(sources, { source })).error);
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
