import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Caption } from "@open-workspace/core/call-agent";
import { decideTurn, introduceFirstSpeech, SpeakingTracker, splitSentences } from "./call-turn.ts";

const caption = (overrides: Partial<Caption> = {}): Caption => ({
  id: "c1",
  participant: "p-bob",
  text: "Mochi, what is on the agenda?",
  final: true,
  startAt: 1000,
  ...overrides,
});

describe("call turn-taking rules", () => {
  it("ignores captions when held, from an agent, partial, or empty", () => {
    const base = { agentName: "Mochi", held: false, quiet: false, expectingReply: false, presenting: false, speakingShare: 0, maxSpeakingShare: 25 };
    assert.deepEqual(decideTurn({ ...base, held: true, caption: caption() }), { action: "ignore", reason: "held" });
    assert.deepEqual(decideTurn({ ...base, caption: caption({ byAgent: true }) }), { action: "ignore", reason: "agent" });
    // Even when expecting a reply or directly named by another agent, an agent caption never starts a turn (AGH-027, HAT-14).
    assert.deepEqual(
      decideTurn({ ...base, expectingReply: true, caption: caption({ participant: "p-pico", byAgent: true, text: "Mochi, can you answer my question?" }) }),
      { action: "ignore", reason: "agent" },
    );
    assert.deepEqual(decideTurn({ ...base, caption: caption({ final: false }) }), { action: "ignore", reason: "partial" });
    assert.deepEqual(decideTurn({ ...base, caption: caption({ text: "   " }) }), { action: "ignore", reason: "empty" });
  });

  it("speaks immediately when addressed by name, even in quiet mode or over speaking share", () => {
    const decision = decideTurn({
      agentName: "Mochi",
      caption: caption({ text: "Mochi, please mute Bob" }),
      held: false,
      quiet: true,
      expectingReply: false,
      presenting: false,
      speakingShare: 80,
      maxSpeakingShare: 25,
    });
    assert.deepEqual(decision, { action: "speak", task: "please mute Bob", addressed: true });
  });

  it("respects quiet mode, expectingReply, speaking share, and falls back to ask_model", () => {
    const base = { agentName: "Mochi", held: false, quiet: false, expectingReply: false, presenting: false, speakingShare: 10, maxSpeakingShare: 25 };
    const unaddressed = caption({ text: "Let's review the Q3 numbers." });
    assert.deepEqual(decideTurn({ ...base, quiet: true, caption: unaddressed }), { action: "ignore", reason: "quiet" });
    assert.deepEqual(decideTurn({ ...base, expectingReply: true, caption: unaddressed }), { action: "speak", task: "Let's review the Q3 numbers.", addressed: false });
    assert.deepEqual(decideTurn({ ...base, speakingShare: 30, caption: unaddressed }), { action: "ignore", reason: "speaking_share" });
    assert.deepEqual(decideTurn({ ...base, speakingShare: 30, presenting: true, caption: unaddressed }), { action: "ask_model", text: "Let's review the Q3 numbers." });
    assert.deepEqual(decideTurn({ ...base, caption: unaddressed }), { action: "ask_model", text: "Let's review the Q3 numbers." });
  });

  it("introduces the agent as AI and names its owner on first speech (EN and zh-CN)", () => {
    const en = introduceFirstSpeech("Welcome everyone.", { agentName: "Mochi", ownerName: "Ada" });
    assert.match(en, /Mochi/);
    assert.match(en, /AI/);
    assert.match(en, /Ada/);
    assert.equal(introduceFirstSpeech(en, { agentName: "Mochi", ownerName: "Ada" }), en);

    const zh = introduceFirstSpeech("\u5927\u5bb6\u597d\u3002", { agentName: "Mochi", ownerName: "Ada", language: "zh-CN" });
    assert.match(zh, /Mochi/);
    assert.match(zh, /AI/);
    assert.match(zh, /Ada/);
  });

  it("tracks speaking share and splits English and CJK sentences", () => {
    const tracker = new SpeakingTracker();
    assert.equal(tracker.share(), 0);
    tracker.recordHuman(3000);
    tracker.recordAgent(1000);
    assert.equal(tracker.share(), 25);

    assert.deepEqual(splitSentences("Hello team! Ready to begin? Let's go."), ["Hello team!", "Ready to begin?", "Let's go."]);
    assert.deepEqual(splitSentences("\u7b2c\u4e00\u53e5\u3002\u7b2c\u4e8c\u53e5\uff1f"), ["\u7b2c\u4e00\u53e5\u3002", "\u7b2c\u4e8c\u53e5\uff1f"]);
  });
});
