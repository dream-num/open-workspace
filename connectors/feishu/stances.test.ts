import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { feishuDeliveryId, feishuInstallation, readFeishu } from "./receive.ts";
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
  it("builds 4 stance buttons with the non-voting decider footer and parses callbacks & readFeishu card.action.trigger", () => {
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
      const payload = {
        schema: "2.0",
        header: { event_id: `ev-${expected}`, event_type: "card.action.trigger", app_id: "cli_app", tenant_key: "tenant_1", create_time: "1700000000" },
        event: {
          operator: { open_id: "ou_finance", tenant_key: "tenant_1" },
          context: { open_chat_id: "oc_room", open_message_id: "om_msg1" },
          action: { value: btn.value },
        },
      };
      const parsed = parseFeishuStanceAction(payload);
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-feishu");
      assert.equal(parsed.optionId, "opt-1");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-f1");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "feishu", workspace: "tenant_1", user: "ou_finance" });

      const delivery = { headers: {}, rawBody: JSON.stringify(payload) };
      assert.equal(feishuInstallation(delivery), "cli_app");
      assert.equal(feishuDeliveryId(delivery), `ev-${expected}`);
      const ev = readFeishu(delivery, "ou_bot");
      assert.equal(ev.kind, "stance");
    }

    // Cross-tenant operator refused
    assert.equal(
      parseFeishuStanceAction({
        schema: "2.0",
        header: { event_id: "ev-x", event_type: "card.action.trigger", app_id: "cli_app", tenant_key: "tenant_1" },
        event: {
          operator: { open_id: "ou_foreign", tenant_key: "tenant_other" },
          context: { open_chat_id: "oc_room", open_message_id: "om_msg1" },
          action: { value: actionRow.actions[0]!.value },
        },
      }),
      undefined,
    );
    assert.equal(parseFeishuStanceAction({ event: { action: { value: "not-a-stance" } } }), undefined);
  });
});
