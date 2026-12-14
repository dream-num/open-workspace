import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CALL_AGENT_BOUNDS, ownShareMs } from "../../platform/core/src/call-agent.ts";
import { callAgentRoom, percentile } from "./call-agent-room.ts";

/*
 * Latency proof for the hosting agent in a live call (MA3; AGH-300, AGH-301, HAT-36):
 * Measures the workspace's own share of a spoken turn (everything except fixed stand-in engine delays
 * and max(turnPause, recognition)) and barge-in stop latency across repeated turns, asserting both
 * stay within 300 ms at the 95th percentile.
 */

for (const people of [2, 25]) {
  test(`HAT-36: ${people} people and one host agent meet the turn and interruption budgets (AGH-300, AGH-301)`, t => measure(t, people));
}

async function measure(t: TestContext, people: number) {
  const TURNS = 8;
  const BARGES = 8;
  const THINK_DELAY_MS = 120;
  const SYNTH_DELAY_MS = 80;

  const { as, voice, speech, modelStub, call, members, stagesByName, eventually, TURN_PAUSE_MS, BARGE_IN_MS } = await callAgentRoom(t, people);
  const bob = members[1];

  // Warm-up turn (opens media entry & voice output once, matching an active call).
  await fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Mochi, warm up." }) });
  await fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: "Ready." }] }) });
  voice.speak(bob.participant, 400);
  await eventually(() => voice.spoken().length >= 1 && voice.spoken().every((u) => u.done), "warm-up turn");
  stagesByName.clear();

  // Measure N turns with fixed stand-in engine delays (AGH-300).
  await fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ speechDelayMs: SYNTH_DELAY_MS, fixedSpeechMs: 120 }) });
  for (let i = 0; i < TURNS; i++) {
    const beforeCount = voice.spoken().length;
    await fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `Mochi, status check ${i + 1}.` }) });
    await fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: `Status ${i + 1} is green.`, delayMs: THINK_DELAY_MS }] }) });
    const speaker = members[1 + i % (members.length - 1)];
    assert.equal(voice.speak(speaker.participant, 400), 1);
    await eventually(() => voice.spoken().length > beforeCount && voice.spoken().every((u) => u.done), `turn ${i + 1}`);
  }

  // Keep the extra synthesis calls for interruptions out of the turn percentiles.
  const synths = [...(stagesByName.get("synthesize") ?? [])];
  const plays = [...(stagesByName.get("play") ?? [])];
  assert.equal(synths.length, TURNS);
  assert.equal(plays.length, TURNS);

  // Measure M barge-in interruptions (AGH-301).
  await fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ speechDelayMs: 0, fixedSpeechMs: 2000 }) });
  for (let i = 0; i < BARGES; i++) {
    const beforeCount = voice.spoken().length;
    const saying = as("ada")("meet.agent.say", { call, text: `Long barge-in sample number ${i + 1}.` });
    await eventually(() => voice.spoken().length > beforeCount, `barge-in ${i + 1} started`);
    const speaker = members[1 + i % (members.length - 1)];
    voice.voiceStart(speaker.participant);
    const result = await saying;
    voice.voiceStop(speaker.participant);
    assert.equal(result.status, 200);
    assert.equal(voice.spoken()[beforeCount].cleared, true);
  }

  const turns = stagesByName.get("turn") ?? [];
  const thinks = stagesByName.get("think") ?? [];
  const barges = stagesByName.get("barge") ?? [];

  assert.equal(turns.length, TURNS, `expected ${TURNS} turn timings, got ${turns.length}`);
  assert.equal(barges.length, BARGES, `expected ${BARGES} barge timings, got ${barges.length}`);

  const ownShares = turns.map((turnMs, idx) =>
    ownShareMs(
      { stages: { turn: turnMs } },
      { recognizeMs: 0, thinkMs: thinks[idx] ?? THINK_DELAY_MS, synthesizeMs: synths[idx] ?? SYNTH_DELAY_MS },
      TURN_PAUSE_MS,
    )!,
  );

  const report = {
    people,
    turns: TURNS,
    barges: BARGES,
    turnPauseMs: TURN_PAUSE_MS,
    bargeInMs: BARGE_IN_MS,
    turnMs: { p50: percentile(turns, 50), p95: percentile(turns, 95) },
    ownShareMs: { p50: percentile(ownShares, 50), p95: percentile(ownShares, 95), limitP95: CALL_AGENT_BOUNDS.ownShareP95Ms },
    thinkMs: { p50: percentile(thinks, 50), p95: percentile(thinks, 95) },
    synthesizeMs: { p50: percentile(synths, 50), p95: percentile(synths, 95) },
    playMs: { p50: percentile(plays, 50), p95: percentile(plays, 95) },
    bargeMs: { p50: percentile(barges, 50), p95: percentile(barges, 95), limitP95: CALL_AGENT_BOUNDS.bargeP95Ms },
  };
  console.log("CALL_AGENT_LATENCY_REPORT " + JSON.stringify(report));

  assert.ok(
    report.ownShareMs.p95 <= CALL_AGENT_BOUNDS.ownShareP95Ms,
    `AGH-300 violated: ownShareMs p95=${report.ownShareMs.p95}ms > ${CALL_AGENT_BOUNDS.ownShareP95Ms}ms`,
  );
  assert.ok(
    report.bargeMs.p95 <= CALL_AGENT_BOUNDS.bargeP95Ms,
    `AGH-301 violated: bargeMs p95=${report.bargeMs.p95}ms > ${CALL_AGENT_BOUNDS.bargeP95Ms}ms`,
  );
}
