import assert from "node:assert/strict";
import { test } from "node:test";
import { changeRich, readRich, styled, toggleMark, writeRich } from "./rich-draft.ts";

test("CHAT-010: rendered positions exclude markup and preserve code, lists and literal punctuation", () => {
  for (const [text, plain] of [
    ["*Launch* _today_ ~beta~ `v2`", "Launch today beta v2"],
    ["- *Design*\n- QA\n1. _Ready_", "- Design\n- QA\n1. Ready"],
    ["请[b]检查[/b]文档", "请检查文档"],
    ["Log\n```\n*x*\n:3d_fire:\n```", "Log\n*x*\n:3d_fire:"],
  ]) {
    const draft = { text, picked: [] };
    const visible = readRich(draft);
    assert.equal(visible.text, plain);
    assert.deepEqual(writeRich(visible), draft);
  }
  assert.equal(styled(readRich({ text: "2*3*4 snake_case_name", picked: [] })), false);
});

test("CHAT-010: empty and unfinished code fences remain editable while typing", () => {
  for (const text of ["```", "```\n", "```\n*literal*", "```\n```", "```\n\n```"]) {
    assert.equal(readRich({ text, picked: [] }).text, text);
  }
});

test("CHAT-011: edits across styled text preserve only untouched mention identities", () => {
  const text = "🚀 *Ready* @all";
  const visible = readRich({ text, picked: [{ start: text.indexOf("@"), length: 4 }] });
  const at = visible.text.indexOf("@");
  assert.equal(visible.picked[0].start, at);
  const replaced = changeRich(visible, at, at + 4, "@all", ["", "", "", ""]);
  assert.deepEqual(writeRich(replaced).picked, []);
  const moved = changeRich(visible, 0, 2, ":3d_fire:", Array(9).fill(""));
  const saved = writeRich(moved);
  assert.equal(saved.text, ":3d_fire: *Ready* @all");
  assert.equal(saved.picked[0].start, saved.text.indexOf("@"));
});

test("CHAT-010: nested formats can be removed independently without exposing delimiters", () => {
  const initial = readRich({ text: "*Launch*", picked: [] });
  const both = readRich(writeRich(toggleMark(initial, 0, 6, "_")));
  assert.equal(both.text, "Launch");
  assert.equal(writeRich(toggleMark(both, 0, 6, "*")).text, "_Launch_");
  assert.equal(writeRich(toggleMark(both, 0, 6, "_")).text, "*Launch*");
});
