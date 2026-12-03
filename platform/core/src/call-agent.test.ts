import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { delegationListProblems } from "./agent-delegation.ts";
import { isEnd, mayMove } from "./call.ts";
import {
  agentStates, agentTransitions, agentWorks, applyCaption, callAgentCapabilities, callAgentEvents, callAgentStages, callAgentTurnSchema, callLiveMessageSchema,
  CALL_AGENT_BOUNDS, CALL_AGENT_DEFAULTS, CALL_AGENT_TARGETS, captionSchema, HOSTING_LISTS, ownShareMs, type Caption,
} from "./call-agent.ts";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";

const ajv = new Ajv();
const said = (text: string, final = false): Caption => ({ id: "c1", participant: "p1", text, final, startAt: 10 });

test("the hosting lists are the owner's: speaking, muting, admitting and messages are free, three acts ask first (AGH-170, AGH-171)", () => {
  for (const free of ["meet.agent.say", "rtc.participant.restrict", "rtc.participant.admit", "rtc.hand.lower", "meet.message.post"]) assert.ok(HOSTING_LISTS.free.includes(free), free);
  for (const ask of ["rtc.participant.remove", "rtc.call.end", "recording.recording.start"]) assert.ok(HOSTING_LISTS.ask.includes(ask), ask);
  assert.deepEqual(delegationListProblems(HOSTING_LISTS, HOSTING_LISTS), []);
});

test("the bounds are the requirements', and the lease lets another worker take over within them (AGH-300 to AGH-305)", () => {
  assert.deepEqual([CALL_AGENT_BOUNDS.turnP95Ms, CALL_AGENT_BOUNDS.ownShareP95Ms, CALL_AGENT_BOUNDS.bargeP95Ms, CALL_AGENT_BOUNDS.stopSeconds, CALL_AGENT_BOUNDS.takeoverSeconds], [2500, 300, 300, 5, 10]);
  assert.equal(CALL_AGENT_DEFAULTS.hostingMinutes, 24 * 60);
  assert.ok(CALL_AGENT_DEFAULTS.renewSeconds * 3 <= CALL_AGENT_DEFAULTS.leaseSeconds, "a lease is renewed well within its length");
  assert.ok(CALL_AGENT_DEFAULTS.leaseSeconds + CALL_AGENT_DEFAULTS.renewSeconds <= CALL_AGENT_BOUNDS.takeoverSeconds, "a lost holder is replaced within the bound");
  assert.equal(CALL_AGENT_TARGETS.turn.p95, CALL_AGENT_BOUNDS.turnP95Ms);
  assert.equal(CALL_AGENT_TARGETS.barge.p95, CALL_AGENT_BOUNDS.bargeP95Ms);
});

test("the workspace's own share of a turn is what the pause and the engines leave (AGH-300)", () => {
  const engines = { recognizeMs: 200, thinkMs: 500, synthesizeMs: 300 };
  assert.equal(ownShareMs({ stages: { turn: 1900 } }, engines), 200);
  assert.equal(ownShareMs({ stages: { turn: 1900 } }, engines, 500), 400, "the pause is a setting");
  assert.equal(ownShareMs({ stages: { turn: 1000 } }, engines), 0);
  assert.equal(ownShareMs({ stages: { think: 500 } }, engines), undefined, "a turn without its whole time has no share");
});

test("a later caption of a segment replaces the earlier one, and a final one stays (AGH-112)", () => {
  let captions = applyCaption([], said("Good"));
  captions = applyCaption(captions, said("Good morning"));
  assert.deepEqual(captions.map((caption) => caption.text), ["Good morning"]);
  captions = applyCaption(captions, { ...said("Good morning, everyone.", true), position: 1, endAt: 900 });
  captions = applyCaption(captions, said("Good mor"));
  assert.deepEqual(captions.map((caption) => [caption.text, caption.final]), [["Good morning, everyone.", true]], "a late partial never undoes a final");
  captions = applyCaption(captions, { ...said("Hello"), id: "c2", participant: "p2" });
  assert.deepEqual(captions.map((caption) => caption.id), ["c1", "c2"]);
});

test("the agent's state moves as its tile shows it: a voice takes it from speaking to listening, a hold stops it working (AGH-101, AGH-122, AGH-175)", () => {
  assert.equal(mayMove(agentTransitions, "speaking", "listening"), true);
  assert.equal(mayMove(agentTransitions, "listening", "speaking"), false, "it thinks before it speaks to what it heard");
  assert.equal(mayMove(agentTransitions, "idle", "speaking"), true, "a host speaks without being named");
  for (const state of agentStates) {
    assert.equal(isEnd(agentTransitions, state), false, state);
    if (state !== "held" && state !== "blocked") assert.equal(mayMove(agentTransitions, state, "held"), true, state);
  }
  assert.equal(mayMove(agentTransitions, "held", "speaking"), false, "a held agent is resumed before it speaks");
  assert.deepEqual(agentStates.filter((state) => !agentWorks(state)), ["held", "blocked"]);
});

test("live messages carry listening, captions and the speech state, each in its shape", () => {
  const live = ajv.compile(callLiveMessageSchema), caption = ajv.compile(captionSchema);
  assert.ok(caption(said("Hi")));
  assert.equal(caption({ ...said("Hi"), speaker: "Ada" }), false, "who spoke is the participant, nothing else");
  assert.ok(live({ type: "listening", listening: { agent: "p9", by: "ada", since: 5 } }));
  assert.ok(live({ type: "listening" }), "off is the state's absence");
  assert.ok(live({ type: "caption", caption: said("Hi") }));
  assert.ok(live({ type: "agent.state", participant: "p9", state: "speaking", utterance: "u1" }));
  assert.ok(live({ type: "agent.state", participant: "p9", state: "blocked", reason: "The speech model does not answer." }));
  assert.equal(live({ type: "agent.state", participant: "p9", state: "shouting" }), false);
  assert.ok(caption({ ...said("Welcome, everyone."), agent: true }), "what an agent said is marked");
  assert.equal(live({ type: "caption" }), false);
});

test("a turn's record holds only the stages there are", () => {
  const turn = ajv.compile(callAgentTurnSchema);
  assert.ok(turn({ call: "c", utterance: "u", at: 1, stages: { endpoint: 520, think: 800, turn: 1700 } }));
  assert.equal(turn({ call: "c", utterance: "u", at: 1, stages: { nap: 1 } }), false);
  assert.deepEqual(Object.keys(CALL_AGENT_TARGETS), [...callAgentStages]);
  for (const stage of callAgentStages) assert.ok(CALL_AGENT_TARGETS[stage].p50 <= CALL_AGENT_TARGETS[stage].p95, stage);
});

test("every capability and event is named by the rules, its schemas compile, and no event carries speech", () => {
  for (const definition of Object.values(callAgentCapabilities)) {
    assert.match(definition.id, CAPABILITY_ID);
    assert.equal(definition.module, definition.id.split(".")[0]);
    assert.doesNotThrow(() => ajv.compile(definition.input), definition.id);
    assert.doesNotThrow(() => ajv.compile(definition.output), definition.id);
  }
  const { appoint, captions, captionList, say, stop } = callAgentCapabilities;
  assert.ok(ajv.validate(appoint.input, { call: "c" }));
  assert.ok(ajv.validate(appoint.input, { meeting: "m", series: true, hear: true }), "appointed before the meeting, for its series");
  assert.ok(ajv.validate(appoint.input, { call: "c", lists: { free: ["meet.agent.say"], ask: [], never: ["rtc.call.end"] } }));
  assert.equal(ajv.validate(appoint.input, {}), false, "an appointment names a call or a meeting");
  assert.equal(ajv.validate(appoint.input, { call: "c", agent: "someone-elses" }), false, "one appoints one's own agent, so none is named (AGH-002)");
  assert.equal(ajv.validate(stop.input, { call: "c", participant: "p" }), false);
  assert.equal(ajv.validate(say.input, { call: "c", text: "" }), false);
  assert.equal((say.channels as readonly string[]).includes("mcp"), false, "the agent's own voice is not a tool (AGH-045)");
  assert.ok(say.leftOut.mcp && say.leftOut.automation && captions.leftOut.automation && captionList.leftOut.automation);
  assert.deepEqual(Object.values(callAgentCapabilities).map((definition) => definition.id).sort(), [
    "meet.agent.appoint", "meet.agent.get", "meet.agent.hold", "meet.agent.resume", "meet.agent.say", "meet.agent.stop", "meet.agent.update",
    "meet.captions.list", "meet.captions.set", "meet.listening.set",
  ]);
  for (const definition of callAgentEvents) {
    assert.match(definition.type, EVENT_TYPE);
    assert.doesNotThrow(() => ajv.compile(definition.data), definition.type);
    assert.deepEqual(Object.keys(definition.data.properties as object).filter((field) => /text|caption|words/i.test(field)), [], definition.type);
  }
  assert.equal(new Set(callAgentEvents.map((definition) => definition.type)).size, callAgentEvents.length);
});
