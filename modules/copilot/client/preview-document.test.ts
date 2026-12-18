import assert from "node:assert/strict";
import { test } from "node:test";
import { diagramData } from "./diagram-data.ts";
import { previewDocument } from "./preview-document.ts";

test("a preview and its Site draft contain only passive markup and bounded local controls", () => {
  const page = previewDocument([
    '<!DOCTYPE html><title>Plan</title><style>h1 { color: teal }</style><h1 onclick="bad()">Plan</h1>',
    '<meta http-equiv="refresh" content="0;url=https://example.invalid"><base href="/">',
    '<iframe srcdoc="bad"></iframe><script>bad()</script><input type="password"><input type="file">',
    '<form action="/"><input name="data"></form><svg><script>bad()</script></svg><img src="/tracker">',
    '<details open><summary>More</summary><input type="checkbox" checked>Local</details>',
    '<output data-univer-cell-text="file:sheet:A1">10</output>',
  ].join(""));
  assert.equal(page?.title, "Plan");
  assert.equal(page.filtered, true);
  assert.match(page.html, /default-src 'none'/);
  assert.match(page.html, /<details open/);
  assert.match(page.html, /<input type="checkbox"/);
  assert.doesNotMatch(page.html, /bad|password|iframe|tracker|script|action=|example\.invalid|data-univer|<base|<form|<svg/);
  assert.equal(previewDocument("<script>discard()</script>"), undefined);
  assert.equal(previewDocument("<div>".repeat(50) + "Deep"), undefined);
});

test("Mermaid supports shared nodes, branches, trees and plain text labels without executing directives", () => {
  const flow = diagramData("flowchart TD\nA[Start] --> B{Review}\nB -->|yes| C[Done]\nB -->|no| A");
  assert.equal(flow?.nodes.length, 3);
  assert.equal(flow?.edges[2].label, "no");
  assert.equal(diagramData("mindmap\n root((Plan))\n   Start\n   End")?.nodes[0].label, "Plan");
  assert.equal(diagramData("flowchart LR\nA --> B\nclick B href 'x'"), undefined);
  assert.equal(diagramData("flowchart LR\n" + "A --> B\n".repeat(1000)), undefined);
});
