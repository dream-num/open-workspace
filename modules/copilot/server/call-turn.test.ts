import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Caption } from "@open-workspace/core/call-agent";
import { callAgentLoop } from "./call-loop.ts";
import { decideTurn, lectureQuestion, parseSpokenHostCommand, SpeakingTracker, splitSentences } from "./call-turn.ts";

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

  it("tracks speaking share and splits English and CJK sentences", () => {
    const tracker = new SpeakingTracker();
    assert.equal(tracker.share(), 0);
    tracker.recordHuman(3000);
    tracker.recordAgent(1000);
    assert.equal(tracker.share(), 25);

    assert.deepEqual(splitSentences("Hello team! Ready to begin? Let's go."), ["Hello team!", "Ready to begin?", "Let's go."]);
    assert.deepEqual(splitSentences("\u7b2c\u4e00\u53e5\u3002\u7b2c\u4e8c\u53e5\uff1f"), ["\u7b2c\u4e00\u53e5\u3002", "\u7b2c\u4e8c\u53e5\uff1f"]);
  });

  it("parses spoken host commands and confirmations in English and Chinese", () => {
    assert.equal(parseSpokenHostCommand("Mochi, hold on, I'll take it from here", "Mochi"), "hold");
    assert.equal(parseSpokenHostCommand("I'll take over", "Mochi"), "hold");
    assert.equal(parseSpokenHostCommand("Mochi, resume hosting", "Mochi"), "resume");
    assert.equal(parseSpokenHostCommand("Mochi, stop hosting", "Mochi"), "stop");
    assert.equal(parseSpokenHostCommand("Mochi, leave the call", "Mochi"), "stop");
    assert.equal(parseSpokenHostCommand("Mochi, stop", "Mochi"), "stop");
    assert.equal(parseSpokenHostCommand("stop", "Mochi"), undefined);
    assert.equal(parseSpokenHostCommand("Mochi, start the lecture", "Mochi"), "lecture");
    assert.equal(parseSpokenHostCommand("Mochi\uff0c\u7ee7\u7eed\u521a\u624d\u7684\u6f14\u8bb2\u3002", "Mochi"), "resumeLecture");
    assert.equal(parseSpokenHostCommand("Mochi, pause lecture", "Mochi"), "pauseLecture");
    assert.equal(parseSpokenHostCommand("Mochi, stop lecture", "Mochi"), "stopLecture");
    assert.equal(parseSpokenHostCommand("start the lecture", "Mochi"), undefined);
    assert.equal(parseSpokenHostCommand("Mochi, do not start the lecture", "Mochi"), undefined);
    assert.equal(parseSpokenHostCommand("Yes, go ahead", "Mochi"), "approve");
    assert.equal(parseSpokenHostCommand("Mochi, approve", "Mochi"), "approve");
    assert.equal(parseSpokenHostCommand("No, cancel", "Mochi"), "decline");
    assert.equal(parseSpokenHostCommand("Mochi, don't do that", "Mochi"), "decline");
    // Chinese phrases (\u escapes in code)
    assert.equal(parseSpokenHostCommand("Mochi\uff0c\u6211\u6765\u63a5\u7ba1", "Mochi"), "hold");
    assert.equal(parseSpokenHostCommand("Mochi\uff0c\u7ee7\u7eed\u4e3b\u6301", "Mochi"), "resume");
    assert.equal(parseSpokenHostCommand("Mochi\uff0c\u505c\u6b62\u4e3b\u6301", "Mochi"), "stop");
    assert.equal(parseSpokenHostCommand("\u597d\u7684\uff0c\u540c\u610f", "Mochi"), "approve");
    assert.equal(parseSpokenHostCommand("\u4e0d\u8981", "Mochi"), "decline");
    // Ordinary speech is not matched
    assert.equal(parseSpokenHostCommand("Let's review the Q3 roadmap.", "Mochi"), undefined);
    assert.equal(parseSpokenHostCommand("Mochi, summarize the notes so far.", "Mochi"), undefined);
  });

  it("returns to a lecture only after an audible answer with an uninterrupted quiet window", async () => {
    assert.ok(lectureQuestion("为什么这么做"));
    assert.ok(lectureQuestion("Can we start?"));
    assert.ok(!lectureQuestion("let me speak"));
    for (const scenario of ["answered", "silent", "interrupted", "follow-up", "held", "unknown", "consent withdrawn"]) {
      let returns = 0, answers = 0;
      const errors: unknown[] = [];
      const loop = callAgentLoop({
        runs: { background: async () => ({
          id: "run", state: "done", said: scenario === "follow-up" ? "Which slide?" : scenario === "unknown" ? "I don't know." : "In May.",
        }) } as any,
        presentations: () => ({ afterQuestion: () => () => { returns++; } }) as any,
        registry: {
          execute: async (id: string) => {
            if (id === "meet.agent.get") return { settings: { quiet: true } };
            if (id === "meet.present.get") return { presentation: {
              presenter: { kind: "person" }, narration: { lecture: "paused", ended: "barge_in" },
            } };
            if (id === "meet.agent.say") {
              answers++;
              return { playedMs: scenario === "silent" ? 0 : 90, interrupted: scenario === "interrupted" ? "voice" : undefined };
            }
          },
        } as any,
        models: {} as any,
        configuration: { value: async (key: string) => key === "copilot.callTurnPauseMs" ? 0 : undefined } as any,
        log: error => errors.push(error),
      });
      await loop.run({
        workspace: "default", call: { id: "call" }, participant: { id: "agent" },
        delegation: { id: "dlg", appointedBy: "ada", agent: { id: "mochi", name: "Mochi" } },
        listening: () => !answers || scenario !== "consent withdrawn",
        held: () => answers > 0 && scenario === "held", signal: AbortSignal.timeout(3000),
        acting: async () => ({ workspace: "default", actor: { id: "ada", kind: "person" } }),
        roster: async () => [{ id: "p-bob", user: { id: "bob", name: "Bob" }, admission: "admitted" }],
        state() {}, started() {}, timed() {},
        async *voices() {}, async *spoken() {}, captionsAfter: async () => [],
        async *captions() {
          yield caption({ text: "Mochi, present Q4 Brief" });
          yield caption({ text: "Mochi, when is the launch?" });
          await new Promise(resolve => setTimeout(resolve, 30));
        },
      } as any);
      assert.deepEqual(errors, []);
      assert.equal(answers, 1, scenario);
      assert.equal(returns, scenario === "answered" ? 1 : 0, scenario);
    }
  });

  it("executes spoken host commands and confirmations only from authorized speaker tracks (AGH-171, AGH-175)", async () => {
    const executed: { capability: string; input: Record<string, unknown>; actorId: string }[] = [];
    let isHeld = false;
    let pending: { id: string; capability: string }[] = [{ id: "req-1", capability: "rtc.participant.remove" }];

    const captionQueue: Caption[] = [
      // Non-host participant ("cho") tries to approve, hold, and stop -> MUST ALL BE IGNORED!
      { id: "c-1", participant: "p-cho", text: "Yes, go ahead", final: true, startAt: 100 },
      { id: "c-2", participant: "p-cho", text: "Mochi, I'll take over", final: true, startAt: 200 },
      { id: "c-3", participant: "p-cho", text: "Mochi, stop hosting", final: true, startAt: 300 },
      // Appointer ("ada") approves pending confirmation -> MUST EXECUTE workspace.request.decide approve!
      { id: "c-4", participant: "p-ada", text: "Yes, go ahead", final: true, startAt: 400 },
      // Co-host ("bob") takes over -> MUST EXECUTE meet.agent.hold!
      { id: "c-5", participant: "p-bob", text: "Mochi, take over", final: true, startAt: 500 },
      // Co-host ("bob") tries to resume -> MUST BE IGNORED (only appointer resumes)!
      { id: "c-6", participant: "p-bob", text: "Mochi, resume hosting", final: true, startAt: 600 },
      // Appointer ("ada") resumes -> MUST EXECUTE meet.agent.resume!
      { id: "c-7", participant: "p-ada", text: "Mochi, resume hosting", final: true, startAt: 700 },
      { id: "c-x", participant: "p-cho", text: "Mochi, start the lecture", final: true, startAt: 720 },
      { id: "c-y", participant: "p-bob", text: "Mochi, resume lecture", final: true, startAt: 730 },
      { id: "c-z", participant: "p-ada", text: "Mochi, start the lecture", final: true, startAt: 740 },
      { id: "c-r", participant: "p-ada", text: "Mochi, continue the lecture", final: true, startAt: 750 },
      // Appointer ("ada") stops -> MUST EXECUTE meet.agent.stop!
      { id: "c-8", participant: "p-ada", text: "Mochi, stop hosting", final: true, startAt: 800 },
    ];

    const controller = new AbortController();
    const loop = callAgentLoop({
      runs: { background: async () => ({ id: "run-1", said: "" }) } as any,
      registry: {
        execute: async (capability: string, input: Record<string, unknown>, context: { actor: { id: string } }) => {
          executed.push({ capability, input, actorId: context.actor.id });
          if (capability === "meet.agent.get") return { pending, settings: { quiet: true } };
          if (capability === "workspace.request.decide") { pending = []; return { id: input.id, state: "approved" }; }
          if (capability === "meet.agent.hold") { isHeld = true; return { state: "held" }; }
          if (capability === "meet.agent.resume") { isHeld = false; return { state: "idle" }; }
          if (capability === "meet.agent.stop") { controller.abort("stopped"); return {}; }
          return {};
        },
      } as any,
      models: { available: async () => false, generate: async () => ({ text: "" }) } as any,
      configuration: { value: async () => undefined } as any,
      log: () => {},
    });

    const session = {
      workspace: "default",
      call: { id: "call-1" },
      delegation: { id: "dlg-1", appointedBy: "ada", agent: { id: "agent-1", name: "Mochi" } },
      listening: () => true,
      participant: { id: "p-agent" },
      signal: controller.signal,
      held: () => isHeld,
      acting: async () => ({ workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "mcp", requestId: "r-0" }),
      roster: async () => [
        { id: "p-ada", user: { id: "ada", name: "Ada" }, role: "host", admission: "admitted" },
        { id: "p-bob", user: { id: "bob", name: "Bob" }, role: "cohost", admission: "admitted" },
        { id: "p-cho", user: { id: "cho", name: "Cho" }, role: "participant", admission: "admitted" },
        { id: "p-agent", user: { id: "agent-1", name: "Mochi" }, kind: "agent", role: "cohost", admission: "admitted" },
      ],
      state: () => {},
      started: () => {},
      timed: () => {},
      voices: async function* () {},
      spoken: async function* () {},
      captionsAfter: async () => [],
      captions: async function* () {
        for (const item of captionQueue) {
          yield item;
        }
      },
    } as any;

    await loop.run(session);

    const commands = executed.filter((entry) => entry.capability !== "meet.agent.get" && entry.capability !== "meet.agenda.get");
    assert.deepEqual(commands, [
      { capability: "workspace.request.decide", input: { id: "req-1", decision: "approve" }, actorId: "ada" },
      { capability: "meet.agent.hold", input: { call: "call-1" }, actorId: "bob" },
      { capability: "meet.agent.resume", input: { call: "call-1" }, actorId: "ada" },
      { capability: "meet.present.narrate", input: { call: "call-1", action: "lecture" }, actorId: "ada" },
      { capability: "meet.present.narrate", input: { call: "call-1", action: "resume" }, actorId: "ada" },
      { capability: "meet.agent.stop", input: { call: "call-1" }, actorId: "ada" },
    ]);
  });

  it("ignores spoken commands from non-admitted co-hosts and skips spoken approval when multiple requests are pending", async () => {
    const executed: { capability: string; input: Record<string, unknown>; actorId: string }[] = [];
    const controller = new AbortController();
    const loop = callAgentLoop({
      runs: { background: async () => ({ id: "run-2", said: "" }) } as any,
      registry: {
        execute: async (capability: string, input: Record<string, unknown>, context: { actor: { id: string } }) => {
          executed.push({ capability, input, actorId: context.actor.id });
          if (capability === "meet.agent.get") {
            return {
              pending: [
                { id: "req-a", capability: "rtc.participant.remove" },
                { id: "req-b", capability: "rtc.call.update" },
              ],
              settings: { quiet: true },
            };
          }
          return {};
        },
      } as any,
      models: { available: async () => false, generate: async () => ({ text: "" }) } as any,
      configuration: { value: async () => undefined } as any,
      log: () => {},
    });

    const session = {
      workspace: "default",
      call: { id: "call-2" },
      delegation: { id: "dlg-2", appointedBy: "ada", agent: { id: "agent-1", name: "Mochi" } },
      participant: { id: "p-agent" },
      signal: controller.signal,
      held: () => false,
      acting: async () => ({ workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "mcp", requestId: "r-0" }),
      roster: async () => [
        { id: "p-ada", user: { id: "ada", name: "Ada" }, role: "host", admission: "admitted" },
        { id: "p-bob-left", user: { id: "bob", name: "Bob" }, role: "cohost", admission: "left" },
        { id: "p-eve-wait", user: { id: "eve", name: "Eve" }, role: "cohost", admission: "waiting" },
      ],
      state: () => {},
      started: () => {},
      timed: () => {},
      voices: async function* () {},
      spoken: async function* () {},
      captionsAfter: async () => [],
      captions: async function* () {
        yield { id: "c-1", participant: "p-bob-left", text: "Mochi, take over", final: true, startAt: 100 };
        yield { id: "c-2", participant: "p-eve-wait", text: "Mochi, stop hosting", final: true, startAt: 200 };
        yield { id: "c-3", participant: "p-ada", text: "Yes, go ahead", final: true, startAt: 300 };
        yield { id: "c-4", participant: "p-ada", text: "No, cancel", final: true, startAt: 400 };
      },
    } as any;

    await loop.run(session);

    const commands = executed.filter((entry) => entry.capability !== "meet.agent.get" && entry.capability !== "meet.agenda.get");
    assert.deepEqual(commands, [], "neither non-admitted co-hosts nor ambiguous multi-pending approvals execute");
  });
});
