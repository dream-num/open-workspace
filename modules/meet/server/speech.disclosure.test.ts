import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { ModelService } from "@open-workspace/server-core/models";
import { speechCapabilities } from "./speech.ts";

/*
 * BP65 Scenario 2: Meeting voice agent self-announces as an AI assistant on its first spoken turn in a call,
 * omits the repeated prefix on subsequent turns in the same call, resets cleanly via `forgetCall` when the
 * call ends, and records a privacy-safe disclosure entry (zero userId).
 */

test("BP65 Scenario 2: Meet voice agent self-announces as AI on first speech only and resets on call end", async () => {
  const spokenInputs: string[] = [];
  const recordedDisclosures: unknown[] = [];

  const delegation = {
    id: "del-1",
    workspace: "default",
    place: { type: "rtc.call", id: "call-1" },
    appointedBy: "ada",
    agent: { id: "agent-ada", name: "Ada's Assistant" },
    role: "host" as const,
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
  };

  let playedMs = 1200;
  let pendingSignal: AbortSignal | undefined;
  const agents = {
    async get() {
      return {
        delegation: delegation.id,
        held: false,
        participant: { id: "p-agent", user: { id: "agent-ada", name: "Ada's Assistant" } },
      };
    },
    async say(_w: string, _c: string, _d: string, utterance: { cancelAudio?(): void }) {
      if (!playedMs) {
        assert.equal(pendingSignal?.aborted, false);
        utterance.cancelAudio?.();
        assert.equal(pendingSignal?.aborted, true);
      }
      return { playedMs };
    },
  } as unknown as CallAgents;

  const models = {
    async available() {
      return { state: "ready" as const };
    },
    async speakStream(input: { text: string; signal: AbortSignal }) {
      pendingSignal = input.signal;
      spokenInputs.push(input.text);
      return {
        chunks: (async function* () {
          yield new Uint8Array([1, 2, 3]);
        })(),
        mediaType: "audio/mpeg",
      };
    },
  } as unknown as ModelService;

  const disclosure = {
    async effectivePolicy() {
      return {
        workspace: "default",
        explicitEnabled: true,
        implicitEnabled: true,
        interactionEnabled: true,
        styles: {
          media: { style: "corner", placement: "bottom-right" },
          audio: { style: "spoken_prefix", placement: "inline" },
          text: { style: "inline_chip", placement: "inline" },
          published: { style: "banner", placement: "top-banner" },
          interaction: { style: "badge", placement: "inline" },
        },
        updatedAt: 1,
        jurisdiction: {
          regime: "CN",
          regionId: "cn-east",
          label: "China",
          citation: "GB 45438-2025",
          explicitMandatory: true,
          implicitMandatory: true,
          interactionMandatory: true,
          publishedTextAndMediaExplicitMandatory: true,
          serviceProviderCodeRequired: true,
          mandatoryStandards: ["c2pa", "gb45438"],
        },
        locks: {
          explicitLocked: true,
          implicitLocked: true,
          interactionLocked: true,
          publishedExplicitLocked: true,
          serviceProviderCodeRequired: true,
        },
      };
    },
    async recordDisclosure(entry: unknown) {
      recordedDisclosures.push(entry);
      return entry as never;
    },
  } as unknown as AiDisclosurePort;

  const { capabilities, forgetCall } = speechCapabilities({
    agents: () => agents,
    models: () => models,
    audiences: () => undefined,
    disclosure: () => disclosure,
    async inForce() {
      return {
        row: { workspace: "default", call: "call-1", delegation: "del-1", settings: { voice: "alloy", language: "en-US" } } as never,
        delegation: delegation as never,
        meeting: undefined,
      };
    },
  });

  const say = capabilities[0];
  const ctx: ExecutionContext = {
    workspace: "default",
    actor: { id: "ada", name: "Ada", kind: "person" },
    scopes: ["read", "write"],
    channel: "page",
    requestId: "req-1",
  };

  // First speech turn: MUST prepend AI self-announcement!
  const first = (await say.run({ call: "call-1", text: "Here is today's agenda." }, ctx)) as {
    announced?: boolean;
    spokenText?: string;
  };
  assert.equal(first.announced, true);
  assert.match(first.spokenText ?? "", /AI assistant/i);
  assert.match(first.spokenText ?? "", /Here is today's agenda\./);
  assert.equal(spokenInputs[0], first.spokenText);
  assert.equal(recordedDisclosures.length, 1);

  // Second speech turn in same call: MUST NOT repeat the announcement!
  const second = (await say.run({ call: "call-1", text: "Next item is Q4 budget." }, ctx)) as {
    announced?: boolean;
    spokenText?: string;
  };
  assert.equal(second.announced, undefined);
  assert.equal(second.spokenText, "Next item is Q4 budget.");
  assert.equal(spokenInputs[1], "Next item is Q4 budget.");

  // After call ends (`forgetCall`), a new turn announces again — even when the utterance discusses "AI assistant" in passing!
  forgetCall("default", "call-1");
  const third = (await say.run({ call: "call-1", text: "Let's discuss our AI assistant roadmap for Q3." }, ctx)) as {
    announced?: boolean;
    spokenText?: string;
  };
  assert.equal(third.announced, true);
  assert.match(third.spokenText ?? "", /^Hello, I am Ada's Assistant, an AI assistant in this meeting\./);
  assert.match(third.spokenText ?? "", /AI assistant roadmap for Q3/);

  // Explicit self-introduction prefix at the start of turn 1 does not double-announce.
  forgetCall("default", "call-1");
  const fourth = (await say.run({ call: "call-1", text: "Hello, I am Ada's Assistant, an AI assistant in this meeting. Ready to begin." }, ctx)) as {
    announced?: boolean;
    spokenText?: string;
  };
  assert.equal(fourth.announced, undefined);
  await say.run({ call: "call-1", text: "Let's begin." }, ctx);
  assert.equal(spokenInputs[4], "Let's begin.");
  assert.equal(recordedDisclosures.length, 3);

  const host = withAppointment({
    ...ctx,
    actor: { ...ctx.actor, agent: { id: delegation.agent.id, name: "Mochi", onItsOwn: true } },
  }, { id: delegation.id });
  delegation.agent.name = "Mochi";
  forgetCall("default", "call-1");
  playedMs = 0;
  await say.run({ call: "call-1", text: "Interrupted." }, host);
  assert.equal(recordedDisclosures.length, 3);
  playedMs = 1200;
  for (const [language, label] of [
    ["en", "I'm Mochi, Ada's AI assistant."],
    ["zh-CN", "\u6211\u662fAda\u7684 AI \u52a9\u624bMochi\u3002"],
  ]) {
    await say.run({ call: "call-1", language, text: "5" }, host);
    await say.run({ call: "call-1", language, text: "6" }, host);
    assert.deepEqual(spokenInputs.slice(-2), [`${label} 5`, "6"]);
    assert.equal((recordedDisclosures.at(-1) as { explicitLabel: string }).explicitLabel, label);
    forgetCall("default", "call-1");
  }
  assert.equal(fourth.spokenText, "Hello, I am Ada's Assistant, an AI assistant in this meeting. Ready to begin.");
});
