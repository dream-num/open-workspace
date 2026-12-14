import assert from "node:assert/strict";
import { test } from "node:test";
import type { Caption } from "@open-workspace/core/call-agent";
import { LIVE_INTERPRETATION_USE, type CallAgents } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { ModelService, SpeakInput } from "@open-workspace/server-core/models";
import type { TextTranslator } from "@open-workspace/server-core/translation";
import type { MeetRepository } from "./repository.ts";
import { createCallLiveTranslation, MEET_INTERPRETATION_SPEECH_USE } from "./translation.ts";

test("direct interpretation is scoped to a final human turn, shared by language and discarded on revocation", async t => {
  const requests: string[] = [];
  let fail = false;
  const ready = async () => ({ state: "ready" as const });
  const models = {
    available: ready,
    async supports(use: string) { return use === LIVE_INTERPRETATION_USE; },
    async speak(input: SpeakInput) {
      await input.authorize?.();
      requests.push(input.use);
      if (input.liveInterpretation && fail) throw new Error("unavailable");
      return { mediaType: "audio/wav", bytes: Buffer.alloc(100), transcript: input.liveInterpretation ? "Direct" : undefined };
    },
  } as unknown as ModelService;
  const service = createCallLiveTranslation({
    repository: {} as MeetRepository,
    calls: {} as Calls,
    agents: () => ({} as CallAgents),
    translator: () => ({ available: ready }) as unknown as TextTranslator,
    models: () => models,
  });
  t.after(service.close);
  const caption = (id: string): Caption => ({
    id, participant: "speaker", final: true, text: "Bonjour", startAt: 0, language: "fr",
    translation: { language: "en", text: "Hello" },
  });
  const play = (id: string, call = "room") => service.hook.interpretCaption("ws", call, caption(id), "en");
  const lease = new AbortController();
  const turn = { signal: lease.signal, read: () => lease.signal.aborted ? undefined : Buffer.alloc(640) };
  service.hook.offerAudio!("ws", "room", caption("one"), turn);
  const [a, b] = await Promise.all([play("one"), play("one")]);
  assert.equal(a?.text, "Direct");
  assert.equal(a?.originalText, "Bonjour");
  assert.deepEqual(a, b);
  assert.deepEqual(requests, [LIVE_INTERPRETATION_USE]);
  assert.equal((await play("one", "elsewhere"))?.text, "Hello");
  fail = true;
  service.hook.offerAudio!("ws", "room", caption("two"), turn);
  assert.equal((await play("two"))?.text, "Hello");
  assert.deepEqual(requests.slice(-2), [LIVE_INTERPRETATION_USE, MEET_INTERPRETATION_SPEECH_USE]);
  service.hook.offerAudio!("ws", "room", caption("three"), turn);
  lease.abort();
  assert.equal(await play("three"), undefined);
  assert.equal(requests.length, 4);
});
