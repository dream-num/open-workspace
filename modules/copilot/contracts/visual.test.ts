import assert from "node:assert/strict";
import { test } from "node:test";
import { answerBlock, answerText } from "./answer.ts";
import { visual } from "./visual.ts";

const chart = { kind: "bar", title: "Returns", labels: ["Mon", "Tue"], unit: "kg", series: [{ name: "Actual", values: [-2, 3] }] };
const block = (value: unknown) => "```workspace-view\n" + JSON.stringify(value) + "\n```";

test("the answer contract keeps data accessible across copy and speech", () => {
  const source = block(chart);
  assert.deepEqual(answerBlock(source), { kind: "visual", view: chart });
  assert.equal(answerText(source, true), "Returns\nActual · Mon -2kg, Tue 3kg");
  assert.equal(answerText(source), answerText(source, true));
  const html = "```workspace-html\n<h2>Orders</h2>\n```";
  assert.equal(answerText(html, true), "");
  assert.equal(answerText(html), "<h2>Orders</h2>");
  assert.equal(answerBlock(html.slice(0, -1)), undefined);
  assert.equal(answerBlock(source.slice(0, -1)), undefined);
  assert.equal(answerBlock(source.replace("workspace-view", "json")), undefined);
});

test("bad dimensions, non-numbers, invalid percentages and ambiguous fields stay inert", () => {
  const field = { label: "Day", type: "date" };
  for (const bad of [
    { ...chart, labels: ["Mon"] }, { ...chart, kind: "pie" }, { ...chart, kind: "send" },
    { ...chart, series: [{ name: "Totals", values: ["3", null] }] },
    { ...chart, labels: Array.from({ length: 25 }, (_, i) => String(i)) },
    { kind: "metrics", title: "Progress", items: [{ label: "A", text: "One", progress: 101 }] },
    { kind: "form", title: "Plan", fields: [field, field] },
    { kind: "form", title: "Plan", fields: [{ ...field, type: "text", options: "Acme" }] },
    { kind: "form", title: "Plan", fields: [{ ...field, type: "select", options: ["A", "A"] }] },
    { kind: "form", title: "Plan", fields: [{ ...field, type: "password" }] },
    { kind: "form", title: "Plan", fields: Array(9).fill(field) },
  ]) assert.equal(answerBlock(block(bad)), undefined);
  assert.equal(visual(JSON.stringify(chart).replace("-2", "1e400")), undefined);
  assert.equal(visual(" ".repeat(24000) + JSON.stringify(chart)), undefined);
  assert.equal(visual('{"kind":"form"'), undefined);
  assert.equal(visual(JSON.stringify({ ...chart, kind: "line" }))?.kind, "line");
});
