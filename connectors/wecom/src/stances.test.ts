import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readWecom, wecomDeliveryId } from "./receive.ts";
import { buildWecomStanceTemplateCard, parseWecomStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-550e8400-e29b-41d4-a716-446655440000",
  optionId: "opt-6ba7b810-9dad-11d1-80b4-00c04fd430c8",
  optionVersion: 2,
  proposalId: "sp-7c9e6679-7425-40de-944b-e07fc1f90ae7",
  question: "Adopt new vendor SLA?",
  optionTitle: "99.95% SLA tier",
  deciderName: "Sales Director",
};

describe("WeCom 4-stance template_card builder & callback parser (BP90)", () => {
  it("builds 4 stance buttons <= 128 bytes on real UUIDs and parses template_card_event XML via readWecom", () => {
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
      assert.ok(
        Buffer.byteLength(btn.key, "utf8") <= 128,
        `WeCom EventKey must fit within 128 bytes, got ${Buffer.byteLength(btn.key, "utf8")}`,
      );
      const parsed = parseWecomStanceAction({
        Event: "template_card_event",
        ToUserName: "ww_corp",
        FromUserName: "zhangsan",
        CreateTime: String(1700000000 + idx),
        TaskId: "task-wc-1",
        ChatId: "chat_wc_1",
        EventKey: btn.key,
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, prompt.decisionId);
      assert.equal(parsed.optionId, prompt.optionId);
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, prompt.proposalId);
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "wecom", workspace: "ww_corp", user: "zhangsan" });
      assert.ok(parsed.deliveryId.endsWith(String(1700000000 + idx)));
    }

    // Verify readWecom & wecomDeliveryId XML wiring + bot rejection
    const xml = `<xml><ToUserName><![CDATA[ww_corp]]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName><CreateTime>1700000100</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[${tpl.button_list[0]!.key}]]></EventKey><TaskId><![CDATA[task-wc-1]]></TaskId><AgentID>1000002</AgentID></xml>`;
    const delivery = { method: "POST", headers: {}, rawBody: xml };
    assert.ok(wecomDeliveryId(delivery)?.includes("1700000100"));
    const ev = readWecom(delivery, "1000002");
    assert.equal(ev.kind, "stance");
    if (ev.kind === "stance") {
      assert.equal(ev.stance.decisionId, prompt.decisionId);
      assert.equal(ev.stance.stance, "agree");
    }

    assert.equal(parseWecomStanceAction({ Event: "template_card_event", ToUserName: "ww_corp", FromUserName: "sys", TaskId: "t1", EventKey: tpl.button_list[0]!.key }), undefined);
    assert.equal(parseWecomStanceAction({ Event: "click", EventKey: "other" }), undefined);
  });
});
