import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeReadback, requestedRow } from "./data-nodes.ts";

test("an ordinal refers to the exact source position, independent of the model's page arithmetic", () => {
  const question = "Which is the 27th item in recorded order? Return just the label.";
  assert.equal(requestedRow(question), 26);
  assert.equal(requestedRow("Get row 1."), 0);
  assert.equal(requestedRow("Get row 10 and row 11."), undefined);
  assert.equal(requestedRow("Find the 3rd highest amount."), undefined);
  assert.equal(requestedRow("Get the price on March 27th."), undefined);
  const sampleRows = [{ label: "abc", id: 17 }];
  assert.equal(nodeReadback(question, { offset: 20, sampleRows }, 26), undefined);
  assert.equal(nodeReadback(question, { offset: 26, sampleRows }, 26), "abc");
  assert.equal(nodeReadback(question, { offset: 26, sampleRows: [{ label: "[link](url)" }] }, 26), undefined);
});

test("a sample, a different column or the wrong reducer cannot satisfy a numeric total", () => {
  const prompt = "How many units in total? Only the number.";
  const aggregate = { column: "units", operation: "sum", value: 0 };
  assert.equal(nodeReadback(prompt, { aggregate }), "0");
  assert.equal(nodeReadback(prompt, { sampleRows: [{ units: 20 }] }), undefined);
  assert.equal(nodeReadback(prompt, { aggregate: { ...aggregate, operation: "count" } }), undefined);
  assert.equal(nodeReadback(prompt, { aggregate: { ...aggregate, column: "price" } }), undefined);
});

test("a filtered literal must match the entire result and the requested parameter", () => {
  const prompt = "What is the status for department Sales? Give only the status.";
  const page = { rowCount: 1, offset: 0, sampleRows: [{ status: "Ready", id: "private" }] };
  const parameters = { department: "Sales" };
  assert.equal(nodeReadback(prompt, page, undefined, parameters), "Ready");
  assert.equal(nodeReadback(prompt, page, undefined, { department: "IT" }), undefined);
  assert.equal(nodeReadback(prompt, page, undefined, { department: "Sales", year: "2025" }), undefined);
  for (const changes of [{ offset: 1 }, { rowCount: 2 }, { next: 1 }, { truncated: true }, { sampleRows: [] }]) {
    assert.equal(nodeReadback(prompt, { ...page, ...changes }, undefined, parameters), undefined);
  }
});

test("verified rows and sums reject unrelated filters and substring matches", () => {
  const prompt = "Sum the units across all North sales. Only the number.";
  const aggregate = { column: "units", operation: "sum", value: 100 };
  assert.equal(nodeReadback(prompt, { aggregate }, undefined, { region: "North" }), "100");
  assert.equal(nodeReadback(prompt, { aggregate }, undefined, { region: "South" }), undefined);
  assert.equal(nodeReadback(prompt, { aggregate: { ...aggregate, column: "it" } }), undefined);
  const page = { offset: 26, sampleRows: [{ label: "Wrong" }] };
  assert.equal(nodeReadback("27th item in North. Return just the label.", page, 26, { region: "South" }), undefined);
});
