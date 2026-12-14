import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { MeetingSummary, Transcript } from "../../platform/core/src/call-artifacts.ts";
import { CALL_AGENT_BOUNDS } from "../../platform/core/src/call-agent.ts";
import { callAgentRoom, percentile } from "./call-agent-room.ts";

async function script(port: number, action: string, body: object) {
  const response = await fetch(`http://127.0.0.1:${port}/stub/${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  await response.text();
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string) {
  const deadline = performance.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert.ok(performance.now() < deadline, label);
    await wait(100);
  }
}

function stats(values: number[]) {
  return { count: values.length, p50: percentile(values, 50), p95: percentile(values, 95), max: percentile(values, 100) };
}

test("HAT-29/30/32/36: a 25-person release review keeps private notes through overlapping turns and interruptions", async t => {
  const seconds = Number(process.env.MEET_SECRETARY_SECONDS ?? 1800);
  assert.ok(Number.isInteger(seconds) && seconds >= 30 && seconds <= 7200 && seconds % 10 === 0);
  const { as, chat, revision, voice, speech, modelStub, members, call, stagesByName, eventually } = await callAgentRoom(t, 25, true);
  const host = async (name: string, input: object) => {
    const result = await as("ada")(name, input);
    assert.equal(result.status, 200, name);
    return result.body;
  };
  const respond = (text: string) => script(modelStub.port, "script", { model: "gpt-4.1", responses: [{ text, delayMs: 120 }] });
  const failover = process.env.MEET_SECRETARY_FAILOVER === "1";
  let primary: { port: number } | undefined;
  let delayed = false;
  if (failover) {
    assert.equal(seconds, 120, "The fault sequence needs four short sections");
    assert.notEqual(process.env.MEET_SECRETARY_CONTINUOUS, "1");
    const { startModelStub } = await import(new URL("../support/model-stub.mjs", import.meta.url).href);
    const stub = await startModelStub({ onChat: async () => { if (delayed) await wait(2500); } });
    t.after(() => stub.close());
    primary = stub;
    const connection = await host("models.connection.create", { preset: "openai", name: "Minutes primary",
      address: stub.url, key: stub.key, limits: { concurrency: 2, timeoutMs: 1000 } });
    assert.equal((await host("models.connection.test", { id: connection.id })).ok, true);
    const { uses } = await host("models.use.list", {});
    const use = "minutes.summary";
    const expectedVersion = uses.find((entry: { id: string }) => entry.id === use).version;
    const settings = { use, expectedVersion, model: { connection: connection.id, model: "gpt-4.1" },
      fallbacks: [{ connection: chat, model: "gpt-4.1" }] };
    assert.equal((await as("bob")("models.use.update", settings)).status, 403);
    await host("models.use.update", settings);
  }
  const expected: string[] = [];
  const replies: string[] = [];
  const discussion: string[] = [];
  const writes: number[] = [];
  const lag: number[] = [];
  let transcript: string | undefined;
  const read = async (): Promise<Transcript | undefined> => {
    transcript ??= (await host("transcription.transcript.find", { call })).transcript;
    if (transcript) return host("transcription.transcript.get", { transcript });
  };
  async function say(text: string, first: number, count: number) {
    await script(speech.port, "say", { text });
    for (let j = 0; j < count; j++) {
      const id = members[(first + j) % members.length].participant;
      expected.push(id + "|" + text);
      assert.equal(voice.speak(id, 400), 1);
    }
  }

  const summaryMs: number[] = [];
  const summaryIds = new Set<string>();
  const firstFrameMs: number[] = [];
  const cumulative: [string, string, string[]][] = [];
  let covered = 0;
  let currentRevision = revision;
  async function summarize(ready: Transcript) {
    const items = ["topic", "decision", "disagreement", "action", "action"].map((kind, i) => {
      const fresh = ready.segments.slice(covered).filter(s => !s.text.startsWith("Mochi,"));
      const segment = fresh[Math.floor(i * (fresh.length - 1) / 4)];
      return { kind, text: i < 3 ? segment.text : "Review the release checklist", due: null, segments: [segment.segmentId] };
    });
    // The recovered primary returns a valid but empty draft. The next
    // fallback must see both ungrounded sections and keep prior citations.
    const recovered = primary && summaryIds.size === 2;
    const text = JSON.stringify({ items: recovered ? [] : [...items, items[3]] });
    if (primary) {
      delayed = summaryIds.size === 1;
      const fault = [{ status: 503 }, { text }, { text }, { status: 429, retryAfter: 600 }][summaryIds.size];
      await script(primary.port, "script", { model: "gpt-4.1", responses: [fault] });
    }
    if (!recovered) await respond(text);
    const generating = performance.now();
    const { summary } = await host("minutes.summary.generate", { transcript });
    const minutes = await until<MeetingSummary>(() => host("minutes.summary.get", { summary }), m => m.state === "ready" || m.state === "failed", "minutes");
    if (minutes.state !== "ready") {
      const usage = await host("models.usage.list", { use: "minutes.summary" });
      assert.fail(JSON.stringify(usage.map(({ connectionName, outcome }: { connectionName: string; outcome: string }) => ({ connectionName, outcome }))));
    }
    summaryMs.push(performance.now() - generating);
    assert.equal(minutes.sourceRevision, ready.revision);
    assert.ok(ready.segments.at(-1)!.startMs >= (discussion.length - 1) * 10_000 - 1000, "timeline reset on resume");
    assert.ok(!summaryIds.has(summary));
    const denied = await as("bob")("minutes.summary.get", { summary });
    assert.ok([403, 404].includes(denied.status));
    const prior = Array.from(summaryIds).at(-1);
    if (prior) {
      const pinned = await host("minutes.summary.get", { summary: prior });
      assert.equal(pinned.structuredResult.length, cumulative.length);
      assert.ok(pinned.sourceRevision < ready.revision);
    }
    summaryIds.add(summary);
    if (!recovered) for (const item of items) cumulative.push([item.kind, item.text, item.segments]);
    assert.deepEqual(minutes.structuredResult.map(p => [p.kind, p.text, p.evidence.map(e => e.segmentId)]), cumulative);
    assert.ok(minutes.structuredResult.every(p => p.evidence.every(e => e.transcriptRevision === ready.revision)));
    const calls = await (await fetch(`http://127.0.0.1:${recovered ? primary!.port : modelStub.port}/stub/requests`)).json() as { messages?: { content: string }[] }[];
    if (primary) {
      const usage = await host("models.usage.list", { use: "minutes.summary" });
      assert.equal(usage.filter((row: { outcome: string }) => row.outcome === "done").length, summaryIds.size);
      const primaryOutcomes = usage.filter((row: { connectionName: string }) => row.connectionName === "Minutes primary")
        .map((row: { outcome: string }) => row.outcome);
      assert.deepEqual(primaryOutcomes.sort(), ["failed", "timeout", "done", "rate_limited"].slice(0, summaryIds.size).sort());
    }
    const input = calls.findLast(r => r.messages?.some(m => m.content.includes("Summarize only the supplied meeting transcript")));
    const sent = JSON.parse(input!.messages!.at(-1)!.content) as { id: string }[];
    assert.deepEqual(sent.map(s => s.id), ready.segments.slice(covered).map(s => s.segmentId));
    if (!recovered) covered = ready.segments.length;
    assert.equal((await host("minutes.summary.generate", { transcript })).summary, summary);
    console.log("SECRETARY_MINUTES", JSON.stringify({ passages: ready.segments.length, sent: sent.length, points: cumulative.length, summaryMs: summaryMs.at(-1) }));
  }
  async function notes(on: boolean) {
    const result = await host("meet.agent.update", { call, notes: on, revision: currentRevision });
    currentRevision = result.delegation.revision;
  }

  const section = seconds < 300 ? 3 : 30;
  const continuous = process.env.MEET_SECRETARY_CONTINUOUS === "1";
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  t.after(() => { loop.disable(); });
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let round = 0; round < seconds / 10; round++) {
    const due = start + round * 10_000;
    await wait(Math.max(0, due - performance.now()));
    lag.push(Math.max(0, performance.now() - due));
    const phase = round % 6;
    const context = ["Review the release checklist and rollback readiness", "Approve the staged rollout", "Dispute the forecast and review the release checklist",
      "Review the release checklist", "Review the release checklist with security", "Review the release checklist with support"][phase];
    if (phase === 0) await host("meet.agent.hold", { call });
    const before = performance.now();
    const statement = `${context} for release ${round + 1}.`;
    discussion.push(statement);
    await say(statement, round, round % 30 === 0 ? members.length : 3);
    await until(read, tr => tr?.segments.length === expected.length, "overlapping speakers " + round);
    writes.push(performance.now() - before);
    if (phase === 0) await host("meet.agent.resume", { call });
    await script(speech.port, "delay", { speechDelayMs: 80, fixedSpeechMs: 240 });
    const reply = `Release ${round + 1} needs a review.`;
    replies.push(reply);
    await respond(reply);
    const index = voice.spoken().length;
    const questionAt = performance.now();
    await say(`Mochi, what is the status of release ${round + 1}?`, round + 3, 1);
    await eventually(() => voice.spoken()[index]?.frames > 0, "first audio frame " + round);
    firstFrameMs.push(performance.now() - questionAt);
    await eventually(() => !!voice.spoken()[index]?.done, "reply " + round);
    assert.equal(voice.spoken()[index].cleared, false);
    if (round % 3 === 2) {
      await script(speech.port, "delay", { speechDelayMs: 0, fixedSpeechMs: 2000 });
      const text = `Read the extended report for release ${round + 1}.`;
      replies.push(text);
      const saying = host("meet.agent.say", { call, text });
      await eventually(() => voice.spoken().length > index + 1, "long speech");
      const id = members[(round + 4) % members.length].participant;
      voice.voiceStart(id);
      await saying;
      voice.voiceStop(id);
      assert.equal(voice.spoken()[index + 1].cleared, true);
    }
    assert.equal(voice.spoken().length, replies.length);
    // Finish each recorded section before taking a private break. Hearing stays on.
    if (!continuous && (round + 1) % section === 0 && round + 1 < seconds / 10) {
      await notes(false);
      const ready = await until(read, tr => tr?.state === "ready", "section transcript");
      assert.ok(ready);
      assert.equal(ready.segments.length, expected.length);
      await script(speech.port, "say", { text: "This remark is outside the notes." });
      assert.equal(voice.speak(members[0].participant, 400), 1);
      await summarize(ready);
      assert.equal((await read())?.revision, ready.revision, "notes changed during the break");
      await notes(true);
    }
    if (phase === 5 || round + 1 === seconds / 10) {
      const usage = process.cpuUsage(cpu);
      const { heapUsed, rss } = process.memoryUsage();
      console.log("SECRETARY_SAMPLE", JSON.stringify({ seconds: Math.round((performance.now() - start) / 1000),
        round: round + 1, passages: expected.length, heapUsed, rss, cpuMs: (usage.user + usage.system) / 1000,
        loopP99Ms: loop.percentile(99) / 1e6, turnMs: stats((stagesByName.get("turn") ?? []).slice(-6)), writeMs: stats(writes.slice(-6)) }));
      loop.reset();
    }
  }
  const end = start + seconds * 1000;
  while (performance.now() < end) await wait(end - performance.now());
  const durationMs = performance.now() - start;
  await host("meet.listening.set", { call, on: false });
  const ready = await until(read, tr => tr?.state === "ready", "final transcript");
  assert.ok(ready);
  assert.deepEqual(ready.segments.map(s => s.speaker.endpointId + "|" + s.text).sort(), expected.sort());
  assert.equal(new Set(ready.segments.map(s => s.segmentId)).size, expected.length);
  assert.ok(ready.segments.every((s, i, list) => !i || s.startMs >= list[i - 1].startMs));
  assert.deepEqual((await as("bob")("transcription.transcript.find", { call })).body, {});
  assert.ok([403, 404].includes((await as("bob")("transcription.transcript.get", { transcript })).status));
  const requests = await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { input?: string }[];
  const actual = requests.flatMap(r => r.input ? [r.input] : []);
  assert.equal(actual.length, replies.length);
  replies.forEach((text, i) => assert.ok(actual[i].endsWith(text), "reply " + i));

  await summarize(ready);
  const turnMs = stats(stagesByName.get("turn") ?? []);
  const bargeMs = stats(stagesByName.get("barge") ?? []);
  console.log("SECRETARY_REPORT", JSON.stringify({ durationMs, passages: expected.length, outputs: replies.length,
    turnMs, bargeMs, writeMs: stats(writes), lagMs: stats(lag), firstFrameMs: stats(firstFrameMs), summaryMs: stats(summaryMs) }));
  assert.equal(summaryMs.length, continuous ? 1 : Math.ceil(seconds / 10 / section));
  assert.equal(turnMs.count, seconds / 10);
  assert.equal(bargeMs.count, Math.floor(seconds / 30));
  assert.ok(bargeMs.p95 <= CALL_AGENT_BOUNDS.bargeP95Ms);
  assert.ok(turnMs.p95 < 2000);
  assert.ok(percentile(firstFrameMs, 95) < 2000);
  assert.ok(Math.max(...lag) < 10_000);
});
