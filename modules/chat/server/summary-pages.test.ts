import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@open-workspace/chat-contracts";
import { citedPoint, highlights, messagePages } from "./summary-pages.ts";

test("only consecutive identical messages from one speaker without files share a citation", () => {
  const messages = ["a", "a", "b", "b"].map((id, index) => ({
    id: String(index), sender: { kind: "person", id, name: "Same" }, text: "Status", files: index === 3 ? [{ id: "last" }] : [],
  })) as ChatMessage[];
  const [page] = messagePages(messages, messages.map((msg, number) => ({ number, text: msg.text })));
  assert.deepEqual(page.group.map(m => m.id), ["0", "2", "3"]);
  assert.equal(page.rows[0].occurrences, 2);
});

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

test("a model cannot present local message indices, repetition counts or new amounts as cited facts", () => {
  const source = "Forecast pending. ".repeat(50);
  assert.equal(citedPoint("Message 1 announces 50 orders.", [source]), "Forecast pending.");
  assert.equal(citedPoint("The increase was 25%.", ["The increase was 25."]), "The increase was 25.");
  assert.equal(citedPoint("Revenue grew by 4%.", ["See report"], ["Revenue grew by 4%."]), "Revenue grew by 4%.");
  assert.equal(citedPoint("Target 4.", [""]), undefined);
});
