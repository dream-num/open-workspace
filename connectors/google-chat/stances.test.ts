import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildGoogleChatStanceCard, parseGoogleChatStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-gchat",
  optionId: "opt-gc",
  optionVersion: 2,
  proposalId: "prop-gc",
  question: "Lock in cloud commitment?",
  optionTitle: "2-year reserved tier",
  deciderName: "Sales Director",
};

describe("Google Chat Card v2 4-stance builder & callback parser (BP90)", () => {
  it("builds 4 buttonList actions with non-voting footer and parses CARD_CLICKED payloads", () => {
    const cardEnvelope = buildGoogleChatStanceCard(prompt);
    const cardsV2 = cardEnvelope.cardsV2 as Array<{
      card: { sections: Array<{ widgets: Array<Record<string, unknown>> }> };
    }>;
    const widgets = cardsV2[0]!.card.sections[0]!.widgets;
    const buttonWidget = widgets.find((w) => "buttonList" in w) as {
      buttonList: { buttons: Array<{ text: string; onClick: { action: { function: string; parameters: Array<{ key: string; value: string }> } } }> };
    };
    assert.equal(buttonWidget.buttonList.buttons.length, 4);
    assert.deepEqual(
      buttonWidget.buttonList.buttons.map((b) => b.text),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );

    const footerWidget = widgets.find((w) => "decoratedText" in w) as { decoratedText: { text: string } };
    assert.equal(footerWidget.decoratedText.text, "Stances inform the decision; Sales Director decides");

    for (const [idx, expected] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const btn = buttonWidget.buttonList.buttons[idx]!;
      const parsed = parseGoogleChatStanceAction({
        type: "CARD_CLICKED",
        eventTime: `2026-12-09T04:00:0${idx}Z`,
        user: { name: "users/12345", domainId: "dom-1" },
        space: { name: "spaces/AAAA", spaceType: "SPACE" },
        message: { name: "spaces/AAAA/messages/m1" },
        action: {
          actionMethodName: btn.onClick.action.function,
          parameters: btn.onClick.action.parameters,
        },
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-gchat");
      assert.equal(parsed.optionId, "opt-gc");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-gc");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "google-chat", workspace: "dom-1", user: "users/12345" });
    }

    assert.equal(parseGoogleChatStanceAction({ type: "MESSAGE" }), undefined);
  });
});
