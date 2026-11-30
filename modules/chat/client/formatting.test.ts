import assert from "node:assert/strict";
import { test } from "node:test";
import { blocks, MESSAGE_LIMIT, snippet } from "@open-workspace/chat-contracts/text";
import { formatSelection } from "./formatting.ts";

test("formatting across list items keeps their structure and each picked name when toggled twice", () => {
  const text = "- First\n- @Ada\n- Third";
  const ref = { kind: "person" as const, id: "ada", resource: { workspace: "default", type: "chat.conversation", id: "room" } };
  const draft = { text, picked: [{ ref, start: text.indexOf("@Ada"), length: 4 }] };
  const bold = formatSelection(draft, 0, text.length, "*")!;
  assert.equal(bold.draft.text, "- *First*\n- *@Ada*\n- *Third*");
  assert.deepEqual(blocks(bold.draft.text, bold.draft.picked.map(({ start, length }) => ({ ref, start, length })))[0], {
    type: "list", ordered: false, items: [[{ type: "bold", children: [{ type: "text", text: "First" }] }],
      [{ type: "bold", children: [{ type: "mention", ref, text: "@Ada" }] }], [{ type: "bold", children: [{ type: "text", text: "Third" }] }]],
  });
  assert.deepEqual(formatSelection(bold.draft, bold.start, bold.end, "*")?.draft, draft);
  const mention = draft.picked[0];
  const italic = formatSelection(draft, mention.start, mention.start + mention.length, "_")!;
  assert.deepEqual(italic.draft.picked, [{ ...mention, start: mention.start + 1 }]);
  assert.deepEqual(formatSelection(italic.draft, italic.start, italic.end, "_")?.draft, draft);
});

test("keyboard formatting keeps code fences intact and the message within its size limit", () => {
  const draft = { text: "Intro\n```\nconst a = 2;\n```\nDone", picked: [] };
  assert.equal(formatSelection(draft, 0, draft.text.length, "_")?.draft.text, "_Intro_\n```\nconst a = 2;\n```\n_Done_");
  assert.equal(formatSelection({ text: "a".repeat(MESSAGE_LIMIT), picked: [] }, 0, 5, "*"), undefined);
});

test("explicit formatting applies within a word in any script, while ordinary arithmetic and identifiers remain literal", () => {
  for (const [text, selected] of [["请检查明天的清单", "检查"], ["Reviewing", "Review"], ["unreviewed", "view"], ["2*3*4", "3"]]) {
    const start = text.indexOf(selected), end = start + selected.length;
    const draft = { text, picked: [] };
    const bold = formatSelection(draft, start, end, "*")!;
    const children = [
      ...(start > 0 ? [{ type: "text", text: text.slice(0, start) }] : []),
      { type: "bold", children: [{ type: "text", text: selected }] },
      ...(end < text.length ? [{ type: "text", text: text.slice(end) }] : []),
    ];
    assert.deepEqual(blocks(bold.draft.text), [{ type: "paragraph", children }]);
    assert.equal(snippet(bold.draft.text), text);
    assert.equal(bold.draft.text.slice(bold.start, bold.end), selected);
    assert.deepEqual(formatSelection(bold.draft, bold.start, bold.end, "*")?.draft, draft);
  }
  const text = "请@Ada检查";
  const ref = { kind: "person" as const, id: "ada", resource: { workspace: "default", type: "chat.conversation", id: "room" } };
  const italic = formatSelection({ text, picked: [{ ref, start: 1, length: 4 }] }, 1, 5, "_")!;
  const range = italic.draft.picked[0];
  assert.deepEqual(blocks(italic.draft.text, [{ ref, start: range.start, length: range.length }]), [{ type: "paragraph", children: [
    { type: "text", text: "请" }, { type: "italic", children: [{ type: "mention", ref, text: "@Ada" }] }, { type: "text", text: "检查" },
  ] }]);
  const plain = "2*3*4 a*b*c snake_case_name <b>literal</b> \\[b]example[/b] [b]unfinished";
  assert.deepEqual(blocks(plain), [{ type: "paragraph", children: [{ type: "text", text: plain }] }]);
});
