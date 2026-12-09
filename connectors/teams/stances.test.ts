import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildTeamsStanceAdaptiveCard, parseTeamsStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-teams",
  optionId: "opt-t1",
  optionVersion: 2,
  proposalId: "prop-t1",
  question: "Offer enterprise discount?",
  optionTitle: "12% with annual commitment",
  deciderName: "Sales Director",
};

describe("Microsoft Teams 4-stance Adaptive Card builder & parser (BP90)", () => {
  it("builds 4 Action.Submit buttons with non-voting footer and parses invoke/message callbacks", () => {
    const card = buildTeamsStanceAdaptiveCard(prompt);
    const body = card.body as Array<{ text: string }>;
    assert.ok(body.some((b) => b.text === "Stances inform the decision; Sales Director decides"));

    const actions = card.actions as Array<{ type: string; title: string; data: Record<string, unknown> }>;
    assert.equal(actions.length, 4);
    assert.deepEqual(
      actions.map((a) => a.title),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );
    assert.ok(actions.every((a) => a.type === "Action.Submit"));

    for (const [idx, expected] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const act = actions[idx]!;
      const parsed = parseTeamsStanceAction({
        id: `act-${expected}`,
        replyToId: "msg-root-1",
        from: { id: "29:user", aadObjectId: "aad-fin-1" },
        recipient: { id: "28:bot-app" },
        conversation: { id: "19:chan@thread.tacv2", tenantId: "tenant-ms" },
        channelData: { tenant: { id: "tenant-ms" } },
        value: act.data,
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-teams");
      assert.equal(parsed.optionId, "opt-t1");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-t1");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "teams", workspace: "tenant-ms", user: "aad-fin-1" });
    }

    assert.equal(parseTeamsStanceAction({ value: { k: "other" } }), undefined);
  });
});
