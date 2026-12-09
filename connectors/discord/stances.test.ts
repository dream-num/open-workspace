import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDiscordStanceMessage, parseDiscordStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-disc",
  optionId: "opt-d1",
  optionVersion: 2,
  proposalId: "prop-d1",
  question: "Ship beta release Friday?",
  optionTitle: "Ship Friday morning",
  deciderName: "Sales Director",
};

describe("Discord ActionRow 4-stance builder & interaction parser (BP90)", () => {
  it("builds 4 Button components with non-voting embed footer and parses MESSAGE_COMPONENT interactions", () => {
    const msg = buildDiscordStanceMessage(prompt);
    const embeds = msg.embeds as Array<{ footer: { text: string } }>;
    assert.equal(embeds[0]!.footer.text, "Stances inform the decision; Sales Director decides");

    const components = msg.components as Array<{
      type: number;
      components: Array<{ type: number; label: string; custom_id: string }>;
    }>;
    assert.equal(components[0]!.type, 1);
    const buttons = components[0]!.components;
    assert.equal(buttons.length, 4);
    assert.deepEqual(
      buttons.map((b) => b.label),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );

    for (const [idx, expected] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const btn = buttons[idx]!;
      assert.ok(btn.custom_id.length <= 100, "Discord custom_id must be <= 100 chars");
      const parsed = parseDiscordStanceAction({
        type: 3,
        id: `int-${expected}`,
        guild_id: "guild-1",
        channel_id: "chan-1",
        message: { id: "msg-1" },
        member: { user: { id: "user-fin" } },
        data: { custom_id: btn.custom_id },
      });
      assert.ok(parsed);
      assert.equal(parsed.decisionId, "dec-disc");
      assert.equal(parsed.optionId, "opt-d1");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-d1");
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "discord", workspace: "guild-1", user: "user-fin" });
    }

    assert.equal(parseDiscordStanceAction({ type: 2, data: { custom_id: "other" } }), undefined);
  });
});
