import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDingtalkStanceActionCard, parseDingtalkStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-dt",
  optionId: "opt-2",
  optionVersion: 3,
  proposalId: "prop-dt1",
  question: "Extend partner discount?",
  optionTitle: "12% tier",
  deciderName: "Sales Director",
};

describe("DingTalk 4-stance ActionCard builder & callback parser (BP90)", () => {
  it("builds 4 stance buttons with the non-voting footer and parses callbacks", () => {
    const card = buildDingtalkStanceActionCard(prompt);
    const ac = card.actionCard as {
      text: string;
      btns: Array<{ title: string; actionId: string; value: string; actionURL: string }>;
    };
    assert.equal(ac.btns.length, 4);
    assert.deepEqual(
      ac.btns.map((b) => b.title),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );
    assert.ok(ac.text.includes("Stances inform the decision; Sales Director decides"));
    assert.equal(card.footer, "Stances inform the decision; Sales Director decides");

    for (const [idx, expected] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const btn = ac.btns[idx]!;
      const parsed = parseDingtalkStanceAction({
        robotCode: "ding_bot",
        corpId: "corp_1",
        userId: "staff_fin",
        openConversationId: "cid_room",
        outTrackId: "track_1",
        eventId: `dt-${expected}`,
        content: JSON.stringify({
          cardPrivateData: { params: { actionId: btn.actionId, payload: btn.value } },
        }),
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-dt");
      assert.equal(parsed.optionId, "opt-2");
      assert.equal(parsed.optionVersion, 3);
      assert.equal(parsed.proposalId, "prop-dt1");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "dingtalk", workspace: "corp_1", user: "staff_fin" });
    }

    assert.equal(parseDingtalkStanceAction({ robotCode: "ding_bot", content: "{}" }), undefined);
    // Reject non-HTTPS actionBaseUrl
    assert.throws(() => buildDingtalkStanceActionCard({ ...prompt, actionBaseUrl: "javascript:alert(1)" }));
    assert.throws(() => buildDingtalkStanceActionCard({ ...prompt, actionBaseUrl: "http://insecure.example/stance" }));
    // Distinct fallback deliveryId when switching agree -> disagree -> agree
    const btn0 = ac.btns[0]!;
    const click1 = parseDingtalkStanceAction({
      robotCode: "ding_bot", corpId: "corp_1", userId: "staff_fin", openConversationId: "cid_room", outTrackId: "track_1",
      timestamp: "1700000001", content: JSON.stringify({ cardPrivateData: { params: { actionId: btn0.actionId, payload: btn0.value } } }),
    });
    const click2 = parseDingtalkStanceAction({
      robotCode: "ding_bot", corpId: "corp_1", userId: "staff_fin", openConversationId: "cid_room", outTrackId: "track_1",
      timestamp: "1700000009", content: JSON.stringify({ cardPrivateData: { params: { actionId: btn0.actionId, payload: btn0.value } } }),
    });
    assert.notEqual(click1?.deliveryId, click2?.deliveryId);
  });
});
