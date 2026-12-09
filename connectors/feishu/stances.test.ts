import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFeishuStanceCard, parseFeishuStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-feishu",
  optionId: "opt-1",
  optionVersion: 2,
  proposalId: "prop-f1",
  question: "Approve Q3 supplier switch?",
  optionTitle: "Switch to Supplier B",
  deciderName: "Sales Director",
};

describe("Feishu / Lark 4-stance card builder & callback parser (BP90)", () => {
  it("builds 4 stance buttons with the non-voting decider footer and parses callbacks", () => {
    const card = buildFeishuStanceCard(prompt);
    const elements = card.elements as Array<Record<string, unknown>>;
    const actionRow = elements.find((el) => el.tag === "action") as {
      actions: Array<{ text: { content: string }; value: { actionId: string; payload: string } }>;
    };
    assert.equal(actionRow.actions.length, 4);
    assert.deepEqual(
      actionRow.actions.map((a) => a.text.content),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );

    const note = elements.find((el) => el.tag === "note") as { elements: Array<{ content: string }> };
    assert.equal(note.elements[0]?.content, "Stances inform the decision; Sales Director decides");

    for (const [idx, expected] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const btn = actionRow.actions[idx]!;
      const parsed = parseFeishuStanceAction({
        header: { event_id: `ev-${expected}`, app_id: "cli_app", tenant_key: "tenant_1" },
        event: {
          operator: { open_id: "ou_finance" },
          context: { open_chat_id: "oc_room", open_message_id: "om_msg1" },
          action: { value: btn.value },
        },
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-feishu");
      assert.equal(parsed.optionId, "opt-1");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-f1");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "feishu", workspace: "tenant_1", user: "ou_finance" });
    }

    assert.equal(parseFeishuStanceAction({ event: { action: { value: "not-a-stance" } } }), undefined);
  });
});
