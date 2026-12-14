import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { expect } from "@playwright/test";
import type { SignalingLive } from "../../platform/core/src/call-agent.ts";
import { callVoiceStandIn } from "../../apps/api/src/call-voice.testing.ts";
import type { turnOnWithDefaults } from "../../apps/api/src/testing.ts";
import { scriptedProviders } from "./call-agent-room.ts";

type Capability = (id: number, method: string, input: object) => Promise<any>;

/** The native SFU must actually deliver the microphone packets before we inject
 * a deterministic utterance in place of decoding Chrome's two-tone signal. */
export async function stageAssistant(t: TestContext, people: number) {
  const { configure, speech, modelStub } = await scriptedProviders(t);
  const incoming = new Map<number, number>();
  // The voice fixture assigns loopback targets starting at 50000 in track order.
  for (let i = 0; i < people; i++) {
    const port = 50000 + i;
    const receiver = createSocket("udp4");
    receiver.on("message", packet => {
      if (packet.length >= 12 && packet[0] >> 6 === 2) incoming.set(port, performance.now());
    });
    receiver.bind(port, "127.0.0.1");
    await once(receiver, "listening");
    t.after(() => receiver.close());
  }
  const secret = randomBytes(32).toString("hex");
  const voice = await callVoiceStandIn(t, secret, {
    sendsTo: target => performance.now() - (incoming.get(target.port) ?? -Infinity) < 3000,
  });
  const options = { WORKSPACE_RTC_CALL_VOICE_URL: voice.url, WORKSPACE_RTC_CALL_VOICE_SECRET: secret,
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
  let translations = 0, interpretations = 0, narrations = 0, statements = 0;
  let privateLeaks = 0;
  function listen(id: number, event: SignalingLive) {
    for (const message of event.messages) {
      if (id !== 1) {
        if (message.type === "interpretation" || (message.type === "caption" && message.caption.translation)) privateLeaks++;
        continue;
      }
      if (message.type === "caption" && message.caption.final && message.caption.translation?.language === "zh-CN") translations++;
      if (message.type === "interpretation") interpretations++;
    }
  }
  async function start(admin: Parameters<typeof turnOnWithDefaults>[0], capability: Capability, call: string, file: string) {
    await configure(admin, people, true, true);
    const { slides } = await capability(0, "office.slide.add", { id: file, slides: [
      { title: "Launch", notes: "Review the launch checklist.", body: "Release readiness" },
      { title: "Handoff", notes: "Confirm the support handoff.", body: "Confirm coverage" },
    ] });
    await capability(0, "copilot.agent.get", {});
    const appointment = await capability(0, "meet.agent.appoint", { call, hear: true, notes: true, reviewBeforePost: true });
    await capability(0, "meet.agent.update", { call, revision: appointment.delegation.revision, quiet: true });
    await capability(1, "meet.translation.set", { call, language: "zh-CN", interpretation: true });
    await capability(1, "meet.captions.set", { call, on: true });
    const tracks = () => voice.sessions().flatMap(s => s.tracks).filter(track => voice.hears(track.participant));
    await expect.poll(() => tracks().length, { timeout: 30_000, message: "native voice exits" }).toBe(people);
    const say = async (port: number, action: string, body: object) => {
      const response = await fetch(`http://127.0.0.1:${port}/stub/${action}`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.ok(response.ok);
      await response.text();
    };
    await say(speech.port, "delay", { fixedSpeechMs: 220 });
    const spoken: string[] = [];
    async function present(pageNumber: number) {
      const result = await capability(0, "meet.present.narrate", { call, pageNumber });
      assert.equal(result.narration.ended, "completed");
      assert.equal(result.narration.source, "notes");
      narrations++;
      const text = "Confirm launch milestone " + narrations + ".";
      await say(speech.port, "say", { text });
      const track = tracks()[statements % people];
      assert.ok(track);
      assert.equal(voice.speak(track.participant, 400), 1);
      spoken.push(text);
      statements++;
    }
    async function finish() {
      assert.ok(narrations > 0);
      await expect.poll(() => translations >= statements && interpretations > 0, { timeout: 10_000 }).toBe(true);
      const { transcript } = await capability(0, "transcription.transcript.find", { call });
      const read = () => capability(0, "transcription.transcript.get", { transcript });
      await expect.poll(async () => (await read()).segments.length, { timeout: 10_000 }).toBe(spoken.length);
      await capability(0, "meet.listening.set", { call, on: false });
      await expect.poll(async () => (await read()).state).toBe("ready");
      const { segments } = await read();
      assert.deepEqual(segments.map((s: { text: string }) => s.text), spoken);
      const items = [{ kind: "decision", text: spoken[0], due: null, segments: [segments[0].segmentId] }];
      await say(modelStub.port, "script", { model: "gpt-4.1", responses: [{ text: JSON.stringify({ items }) }] });
      const { summary } = await capability(0, "minutes.summary.generate", { transcript });
      const minutes = () => capability(0, "minutes.summary.get", { summary });
      await expect.poll(async () => (await minutes()).state, { timeout: 15_000 }).toBe("ready");
      assert.equal((await minutes()).structuredResult[0].evidence[0].segmentId, segments[0].segmentId);
      assert.equal(privateLeaks, 0);
      return { nativeExits: incoming.size, privateLeaks, narrations, translations, interpretations, statements, summaries: 1 };
    }
    return { present, finish, slide: (page: number) => slides[(page - 1) % slides.length].id as string };
  }
  return { options, listen, start };
}
