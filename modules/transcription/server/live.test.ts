import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallHearingSession } from "@open-workspace/server-core/call-agents";
import type { ModelService, StreamTranscribeInput, TranscribeInput } from "@open-workspace/server-core/models";
import { liveRecognition } from "./live.ts";

test("only a single complete microphone turn under the same listening lease can accompany a caption", async t => {
  for (const scenario of ["single", "multi", "revoked", "whole", "noHost", "off", "retry", "late"] as const) {
    const lease = new AbortController();
    const seen: Array<[string, number]> = [];
    const models = {
      async hearing() { return { streams: scenario !== "whole" }; },
      async supports() { return scenario !== "off"; },
      async transcribe(input: TranscribeInput) {
        assert.ok("mediaType" in input.audio && input.audio.mediaType === "audio/L16");
        return { text: "Final" };
      },
      async streamTranscribe(input: StreamTranscribeInput) {
        async function* text() {
          for await (const _ of input.audio) yield { text: "Partial", final: false };
          if (scenario === "revoked") lease.abort();
          yield { text: "Final", final: true, segment: 0 };
          if (scenario === "retry") {
            yield { text: "Final", final: true, segment: 0 };
            yield { text: "Stale", final: false, segment: 0 };
          }
          if (scenario === "multi") yield { text: "Other", final: true, segment: 1 };
        }
        return { text: text(), done: Promise.resolve({ text: "Final" }) };
      },
    } as unknown as ModelService;
    const session: CallHearingSession = {
      workspace: "ws", call: { id: "call" } as CallHearingSession["call"], fence: 1, signal: t.signal,
      canHearPcm: true, liveVoice: () => scenario === "noHost" ? undefined : lease.signal,
      async hearIn(format) { assert.equal(format, "pcm16"); },
      async *heard() {
        const track = { track: "mic", participant: "bob" };
        yield { ...track, type: "audio", format: "pcm16", payload: Buffer.alloc(640), timestamp: 0, voice: true };
        yield { ...track, type: "voice", speaking: false, at: 20 };
      },
      async caption(caption, audio, uses) {
        if (audio) assert.equal(uses?.lease, lease.signal);
        seen.push([caption.text, audio?.length ?? 0]);
      },
      kept: () => ({ call: "call", origin: { type: "meet.meeting", id: "m" }, owner: "ada",
        delegation: "appointment", startedAt: scenario === "late" ? 101 : 100 }), timed() {},
    };
    const errors: unknown[] = [];
    const kept: string[] = [];
    await liveRecognition(models, error => errors.push(error), () => 100, {
      async append(_, __, segment) { kept.push(segment.text); },
    }).run(session);
    assert.deepEqual(kept, scenario === "late" ? [] : scenario === "multi" ? ["Final", "Other"] : ["Final"], scenario);
    assert.deepEqual(errors, []);
    const expected: Array<[string, number]> = scenario === "whole" ? [] : [["Partial", 0]];
    expected.push(["Final", ["single", "whole", "late", "retry"].includes(scenario) ? 640 : 0]);
    if (scenario === "multi") expected.push(["Other", 0]);
    assert.deepEqual(seen, expected, scenario);
  }
});
