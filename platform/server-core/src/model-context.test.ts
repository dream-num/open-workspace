import assert from "node:assert/strict";
import { test } from "node:test";
import { modelBatches, requestCost, textCost, textParts } from "./models.ts";

test("material retains every record and unicode scalar across page boundaries", () => {
  const text = "a\u{1f310}\u6570".repeat(200);
  const parts = textParts(text, 30);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every(part => textCost(part) <= 30 && part.isWellFormed()));
  const batches = modelBatches(parts, 100);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), parts);
  assert.throws(() => modelBatches([text], 100), { code: "invalid_input" });
});

test("the input estimate charges for tool schemas, images and structured output", () => {
  const messages = [{ role: "user" as const, content: "hello" }];
  const base = requestCost({ messages });
  assert.ok(requestCost({ messages, output: { type: "string" } }) > base);
  assert.ok(requestCost({ messages, tools: [{ name: "read", description: "Read", input: {} }] }) > base);
  assert.ok(requestCost({ messages: [{ role: "user", content: [{ type: "image", data: "AA==", mediaType: "image/png" }] }] }) > base);
});
