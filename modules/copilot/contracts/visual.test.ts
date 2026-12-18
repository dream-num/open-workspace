import assert from "node:assert/strict";
import { test } from "node:test";
import { answerBlock, answerBody, answerText } from "./answer.ts";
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

test("the visible answer and its copy and speech omit provider prefaces but preserve literal code", () => {
  for (const prefix of ["<think>private</think>", "private\n</think>\r\n"]) {
    assert.equal(answerBody(prefix + "Result"), "Result");
    assert.equal(answerText(prefix + "Result"), "Result");
    assert.equal(answerText(prefix + "Result", true), "Result");
  }
  assert.equal(answerBody("<think>unfinished"), "");
  const example = "```xml\n<think>\n</think>\n```";
  assert.equal(answerBody(example), example);
  assert.equal(answerBody("Write `</think>`."), "Write `</think>`.");
});

test("only a closed form fence can supply the missing kind and it still validates every field", () => {
  const field = { label: "Day", type: "date" };
  const form = { title: "Visit", fields: [field] };
  const source = block(form).replace("workspace-view", "workspace-form");
  const canonical = block({ ...form, kind: "form" });
  assert.deepEqual(answerBlock(source), { kind: "visual", view: { kind: "form", ...form } });
  assert.equal(answerText(source), answerText(canonical));
  assert.equal(answerBlock(source.slice(0, -1)), undefined);
  assert.equal(answerBlock(block(form)), undefined);
  assert.equal(answerBlock(source.replace("workspace-form", "json")), undefined);
  for (const invalid of [chart, { ...form, kind: null }, { ...form, fields: [field, field] }, { ...form, fields: [{ ...field, type: "submit" }] }]) {
    assert.equal(answerBlock(block(invalid).replace("workspace-view", "workspace-form")), undefined);
  }
});

test("numeric comparison columns preserve every row and reject mismatched dimensions", () => {
  const columns = { ...chart, kind: "columns", series: [...chart.series, { name: "Plan", values: [0, 4] }] };
  assert.deepEqual(visual(JSON.stringify(columns)), {
    kind: "columns", title: chart.title,
    items: [{ label: "Mon", text: "Actual: -2kg\nPlan: 0kg" }, { label: "Tue", text: "Actual: 3kg\nPlan: 4kg" }],
  });
  assert.equal(answerBlock(block({ ...columns, labels: ["Mon"] })), undefined);
  assert.equal(answerBlock(block({ ...columns, items: [] })), undefined);
});

test("text-only comparisons cannot invent a scale or mask invalid chart data", () => {
  const items = [{ label: "Day", text: "5 to 7" }, { label: "Night", text: "Unconfirmed" }];
  for (const kind of ["bar", "line", "pie"]) {
    const value = { title: "Hours", kind, items };
    assert.deepEqual(visual(JSON.stringify(value)), { kind: "columns", title: "Hours", items });
    assert.equal(answerText(block(value)), "Hours\nDay · 5 to 7\nNight · Unconfirmed");
    assert.equal(answerBlock(block({ ...value, series: [] })), undefined);
    assert.equal(answerBlock(block({ ...value, labels: ["Unknown"] })), undefined);
    assert.equal(answerBlock(block({ ...value, items: [{ label: "Day" }] })), undefined);
  }
});

test("single-series points retain their labels and follow the same chart limits", () => {
  const items = [{ label: "North", value: 7 }, { label: "South", value: 3 }];
  for (const kind of ["bar", "line", "pie"]) {
    const view = { title: "Distance", kind, items, unit: "km" };
    assert.deepEqual(visual(JSON.stringify(view)), {
      kind, title: "Distance", unit: "km", labels: ["North", "South"], series: [{ name: "Distance", values: [7, 3] }],
    });
    assert.equal(answerText(block(view)), "Distance\nNorth 7km\nSouth 3km");
    for (const invalid of [[items[0], items[0]], [{ label: "North", value: "7" }], [items[0], { label: "South", text: "3" }]]) {
      assert.equal(answerBlock(block({ ...view, items: invalid })), undefined);
    }
  }
  for (const values of [[0, 0], [1, -1], [1, 2, 3, 4, 5, 6, 7, 8, 9]]) {
    assert.equal(answerBlock(block({ kind: "pie", title: "Share", items: values.map((value, i) => ({ label: String(i), value })) })), undefined);
  }
});

test("timeline dates can supply missing labels without accepting malformed entries", () => {
  const timeline = { kind: "timeline", title: "Dates" };
  const view = (date: unknown) => block({ ...timeline, items: [{ date, text: "Review" }] });
  assert.equal(answerText(view("Aug 3")), "Dates\nAug 3 · Review");
  assert.equal(answerText(block({ ...timeline, items: [{ date: "Oct 5", label: "Handover" }] })), "Dates\nOct 5 · Handover");
  assert.equal(answerBlock(view(" ")), undefined);
  assert.equal(answerBlock(view(12)), undefined);
  assert.equal(answerBlock(view("Aug 3").replace("timeline", "metrics")), undefined);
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
