import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { platformStanceFooter } from "@open-workspace/core/chat-platform";
import { readSlack } from "./receive.ts";
import { buildSlackStanceBlocks, parseSlackStanceAction, slackStanceProposalRequest } from "./stances.ts";

const prompt = {
  decisionId: "dec-100",
  optionId: "opt-200",
  optionVersion: 2,
  proposalId: "prop-300",
  question: "Extend 12% discount to Acme Corp?",
  optionTitle: "12% with annual commitment",
  optionSummary: "Requires upfront invoice",
  deciderName: "Sales Director",
};

describe("Slack 4-stance Block Kit builder & parser (BP90 DEC-AT-114)", () => {
  it("builds 4 stance buttons and the explicit non-voting decider footer", () => {
    const blocks = buildSlackStanceBlocks(prompt);
    const actionsBlock = blocks.find((b) => b.type === "actions") as {
      block_id: string;
      elements: Array<{ action_id: string; text: { text: string }; value: string }>;
    };
    assert.ok(actionsBlock);
    assert.equal(actionsBlock.block_id, "ow_stance");
    assert.equal(actionsBlock.elements.length, 4);
    assert.deepEqual(
      actionsBlock.elements.map((e) => e.text.text),
      ["Agree", "Disagree", "Agree with conditions", "Question"],
    );

    const footerBlock = blocks.find((b) => b.type === "context") as {
      elements: Array<{ text: string }>;
    };
    assert.equal(footerBlock.elements[0]?.text, platformStanceFooter("Sales Director"));
    assert.equal(footerBlock.elements[0]?.text, "Stances inform the decision; Sales Director decides");

    const req = slackStanceProposalRequest({ conversation: "C123", thread: "1700.1" }, prompt);
    assert.equal(req.kind, "request");
    const parsedBody = JSON.parse(req.body) as { channel: string; thread_ts: string; blocks: unknown[]; text: string };
    assert.equal(parsedBody.channel, "C123");
    assert.equal(parsedBody.thread_ts, "1700.1");
    assert.equal(parsedBody.blocks.length, 3);
    assert.ok(parsedBody.text.includes("Stances inform the decision; Sales Director decides"));
  });

  it("round-trips every Slack block_actions button click via parseSlackStanceAction & readSlack", () => {
    const blocks = buildSlackStanceBlocks(prompt);
    const actionsBlock = blocks.find((b) => b.type === "actions") as {
      elements: Array<{ action_id: string; value: string }>;
    };

    for (const [idx, expectedStance] of (["agree", "disagree", "agree_with_conditions", "question"] as const).entries()) {
      const btn = actionsBlock.elements[idx]!;
      const payload = {
        type: "block_actions",
        trigger_id: `trig-${expectedStance}`,
        team: { id: "T123" },
        user: { id: "UFINANCE", team_id: "T123" },
        channel: { id: "C123" },
        message: { ts: "1700000001.0001" },
        actions: [{ block_id: "ow_stance", action_id: btn.action_id, value: btn.value, action_ts: "1700000002.0001" }],
        ...(expectedStance === "agree_with_conditions"
          ? {
              state: {
                values: {
                  ow_stance_condition: { ow_stance_condition_input: { value: "only with prepayment" } },
                },
              },
            }
          : {}),
        ...(expectedStance === "question"
          ? {
              state: {
                values: {
                  ow_stance_question: { ow_stance_question_input: { value: "What is the churn impact?" } },
                },
              },
            }
          : {}),
      };

      const parsed = parseSlackStanceAction(payload, "UBOT");
      assert.ok(parsed, `Expected stance parsed for ${expectedStance}`);
      assert.equal(parsed.decisionId, "dec-100");
      assert.equal(parsed.optionId, "opt-200");
      assert.equal(parsed.optionVersion, 2);
      assert.equal(parsed.proposalId, "prop-300");
      assert.equal(parsed.stance, expectedStance);
      assert.deepEqual(parsed.speaker, { platform: "slack", workspace: "T123", user: "UFINANCE" });
      if (expectedStance === "agree_with_conditions") assert.equal(parsed.conditionText, "only with prepayment");
      if (expectedStance === "question") assert.equal(parsed.questionText, "What is the churn impact?");

      // Also verify form-encoded Slack interaction delivery via readSlack
      const formBody = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
      const event = readSlack({ headers: {}, rawBody: formBody }, "UBOT");
      assert.equal(event.kind, "stance");
      if (event.kind === "stance") {
        assert.equal(event.stance.stance, expectedStance);
        assert.equal(event.stance.decisionId, "dec-100");
      }
    }
  });

  it("NEVER parses Slack emoji reactions (+1 / thumbsup) as stances and ignores bot/cross-team clicks", () => {
    const reactionEvent = readSlack(
      {
        headers: {},
        rawBody: JSON.stringify({
          type: "event_callback",
          team_id: "T123",
          event_id: "EvEmoji1",
          is_ext_shared_channel: false,
          event: {
            type: "reaction_added",
            user: "UFINANCE",
            reaction: "+1",
            item: { type: "message", channel: "C123", ts: "1700000001.0001" },
            event_ts: "1700000002.0001",
          },
        }),
      },
      "UBOT",
    );
    assert.notEqual(reactionEvent.kind, "stance");

    const blocks = buildSlackStanceBlocks(prompt);
    const btn = (blocks[1] as { elements: Array<{ action_id: string; value: string }> }).elements[0]!;
    const botClick = parseSlackStanceAction(
      {
        type: "block_actions",
        team: { id: "T123" },
        user: { id: "UBOT", team_id: "T123" },
        channel: { id: "C123" },
        message: { ts: "1700.1" },
        actions: [{ block_id: "ow_stance", action_id: btn.action_id, value: btn.value }],
      },
      "UBOT",
    );
    assert.equal(botClick, undefined);

    // One-click agree_with_conditions without modal state supplies a clean default note
    const condBtn = (blocks[1] as { elements: Array<{ action_id: string; value: string }> }).elements[2]!;
    const condClick = parseSlackStanceAction(
      {
        type: "block_actions",
        trigger_id: "trig-cond-nomodal",
        team: { id: "T123" },
        user: { id: "UFINANCE", team_id: "T123" },
        channel: { id: "C123" },
        message: { ts: "1700.1" },
        actions: [{ block_id: "ow_stance", action_id: condBtn.action_id, value: condBtn.value }],
      },
      "UBOT",
    );
    assert.ok(condClick?.conditionText && condClick.conditionText.length > 0);
  });
});
