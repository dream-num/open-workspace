import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildWecomStanceTemplateCard, parseWecomStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-wc",
  optionId: "opt-wc",
  optionVersion: 2,
  proposalId: "prop-wc",
  question: "Adopt new vendor SLA?",
  optionTitle: "99.95% SLA tier",
  deciderName: "Sales Director",
};

describe("WeCom 4-stance template_card builder & callback parser (BP90)", () => {
  it("builds 4 stance buttons with the non-voting footer and parses template_card_event callbacks", () => {
    const card = buildWecomStanceTemplateCard(prompt, "task-wc-1");
    const tpl = card.template_card as {
      card_type: string;
      sub_title_text: string;
      button_list: Array<{ text: string; key: string }>;
    };
    assert.equal(tpl.card_type, "button_interaction");
    assert.equal(tpl.sub_title_text, "Stances inform the decision; Sales Director decides");
    assert.equal(tpl.button_list.length, 4);
    assert.deepEqual(
      tpl.button_list.map((b) => b.text),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );

    for (const [idx, expected] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const btn = tpl.button_list[idx]!;
      assert.ok(btn.key.length <= 128, "WeCom EventKey must fit within 128 bytes");
      const parsed = parseWecomStanceAction({
        Event: "template_card_event",
        ToUserName: "ww_corp",
        FromUserName: "zhangsan",
        TaskId: "task-wc-1",
        ChatId: "chat_wc_1",
        MsgId: `msg-${expected}`,
        EventKey: btn.key,
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-wc");
      assert.equal(parsed.optionId, "opt-wc");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-wc");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "wecom", workspace: "ww_corp", user: "zhangsan" });
    }

    assert.equal(parseWecomStanceAction({ Event: "click", EventKey: "other" }), undefined);
  });
});
