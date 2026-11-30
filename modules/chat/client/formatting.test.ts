import assert from "node:assert/strict";
import { test } from "node:test";
import { blocks, MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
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
