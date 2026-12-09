import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodePlatformStanceValue, encodeCompactStanceKey } from "@open-workspace/core/chat-platform";
import { discordDeliveryId, readDiscord, sealDelivery } from "./receive.ts";
import { buildDiscordStanceMessage, parseDiscordStanceAction } from "./stances.ts";

const prompt = {
  decisionId: "dec-550e8400-e29b-41d4-a716-446655440000",
  optionId: "opt-6ba7b810-9dad-11d1-80b4-00c04fd430c8",
  optionVersion: 2,
  proposalId: "sp-7c9e6679-7425-40de-944b-e07fc1f90ae7",
  question: "Ship beta release Friday?",
  optionTitle: "Ship Friday morning",
  deciderName: "Sales Director",
};

describe("Discord ActionRow 4-stance builder & interaction parser (BP90)", () => {
  it("builds 4 Button components <= 100 chars on real UUIDs and parses MESSAGE_COMPONENT & readDiscord INTERACTION_CREATE", () => {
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
      assert.ok(btn.custom_id.length <= 100, `Discord custom_id must be <= 100 chars, got ${btn.custom_id.length}`);
      const parsed = parseDiscordStanceAction(
        {
          type: 3,
          id: `90000000000000000${idx}`,
          application_id: "111222333444555666",
          guild_id: "guild-1",
          channel_id: "chan-1",
          message: { id: "msg-1" },
          member: { user: { id: "user-fin", bot: false } },
          data: { custom_id: btn.custom_id },
        },
        "bot-1",
      );
      assert.ok(parsed);
      assert.equal(parsed.decisionId, prompt.decisionId);
      assert.equal(parsed.optionId, prompt.optionId);
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, prompt.proposalId);
      assert.equal(parsed.stance, expected);
      assert.deepEqual(parsed.speaker, { platform: "discord", workspace: "discord", user: "user-fin" });
    }

    // Reject bot users, own bot id, delimiter injection, and spoofed JSON without k: "ow_stance"
    const firstBtn = buttons[0]!;
    assert.equal(
      parseDiscordStanceAction({
        type: 3,
        id: "9001",
        guild_id: "guild-1",
        channel_id: "chan-1",
        message: { id: "msg-1" },
        member: { user: { id: "user-bot", bot: true } },
        data: { custom_id: firstBtn.custom_id },
      }),
      undefined,
    );
    assert.equal(
      parseDiscordStanceAction(
        {
          type: 3,
          id: "9002",
          guild_id: "guild-1",
          channel_id: "chan-1",
          message: { id: "msg-1" },
          member: { user: { id: "bot-1" } },
          data: { custom_id: firstBtn.custom_id },
        },
        "bot-1",
      ),
      undefined,
    );
    assert.throws(() =>
      encodeCompactStanceKey({ decisionId: "bad|id", optionId: "opt-1", optionVersion: 1, stance: "agree" }),
    );
    assert.equal(decodePlatformStanceValue({ d: "dec-1", o: "opt-1", v: 1, s: "agree" }), undefined);

    // Gateway INTERACTION_CREATE wiring via readDiscord & discordDeliveryId
    const frame = JSON.stringify({
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        type: 3,
        id: "987654321012345678",
        application_id: "111222333444555666",
        guild_id: "222333444555666777",
        channel_id: "333444555666777888",
        message: { id: "444555666777888999" },
        member: { user: { id: "555666777888999000", bot: false } },
        data: { custom_id: firstBtn.custom_id },
      },
    });
    const sealed = sealDelivery(frame, { applicationId: "111222333444555666", botToken: "tok" }, Date.now(), "inside");
    assert.equal(discordDeliveryId(sealed), "discord_component:987654321012345678");
    const ev = readDiscord(sealed, "bot-1");
    assert.equal(ev.kind, "stance");
    if (ev.kind === "stance") {
      assert.equal(ev.stance.decisionId, prompt.decisionId);
      assert.equal(ev.stance.stance, "agree");
    }

    assert.equal(parseDiscordStanceAction({ type: 2, data: { custom_id: "other" } }), undefined);
  });
});
