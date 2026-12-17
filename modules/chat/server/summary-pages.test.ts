import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@open-workspace/chat-contracts";
import { highlights, messagePages } from "./summary-pages.ts";

test("long message pages preserve ordering, page-local citation numbers and attachment boundaries", () => {
  const messages = Array.from({ length: 200 }, (_, index) => ({
    id: String(index), files: index === 199 ? [{ id: "last" }] : [],
  })) as ChatMessage[];
  const rows = messages.map((message, index) => ({ number: index + 1, text: message.id + "\u6587".repeat(1997) }));
  const pages = messagePages(messages, rows, [{ id: "last", name: "Final", kind: "doc", excerpt: "Last" }]);
  assert.ok(pages.length > 1 && pages.length <= 8);
  assert.deepEqual(pages.flatMap(page => page.group), messages);
  assert.ok(pages.every(page => page.rows[0].number === 1));
  assert.ok(pages.slice(0, -1).every(page => !page.files.length));
  assert.equal(pages.at(-1)?.files[0].name, "Final");
  assert.equal(highlights(messages, 8).at(-1)?.id, "199");
});
