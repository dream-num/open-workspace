import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { delegationListProblems } from "./agent-delegation.ts";
import { isEnd, mayMove } from "./call.ts";
import {
  agentSpeechTransitions, applyCaption, callAgentCapabilities, callAgentEvents, callAgentStages, callAgentTurnSchema, callLiveMessageSchema,
  CALL_AGENT_DEFAULTS, CALL_AGENT_TARGETS, captionSchema, HOSTING_LISTS, type Caption,
} from "./call-agent.ts";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";

const ajv = new Ajv();
const said = (text: string, final = false): Caption => ({ id: "c1", participant: "p1", text, final, startAt: 10 });

test("the hosting lists are the owner's: speaking, muting, admitting and messages are free, what cannot be put right asks", () => {
  for (const free of ["rtc.agent.say", "rtc.participant.restrict", "rtc.participant.admit", "meet.message.post"]) assert.ok(HOSTING_LISTS.free.includes(free), free);
  for (const ask of ["rtc.participant.remove", "rtc.call.end"]) assert.ok(HOSTING_LISTS.ask.includes(ask), ask);
  assert.deepEqual(delegationListProblems(HOSTING_LISTS, HOSTING_LISTS), []);
});

test("the stop's bound is the media lease, and a session's lease is renewed well within it", () => {
  assert.equal(CALL_AGENT_DEFAULTS.stopSeconds, 5);
  assert.ok(CALL_AGENT_DEFAULTS.renewSeconds * 3 <= CALL_AGENT_DEFAULTS.leaseSeconds);
});

test("a later caption of a segment replaces the earlier one, and a final one stays (MA2)", () => {
  let captions = applyCaption([], said("Good"));
  captions = applyCaption(captions, said("Good morning"));
  assert.deepEqual(captions.map((caption) => caption.text), ["Good morning"]);
  captions = applyCaption(captions, { ...said("Good morning, everyone.", true), position: 1, endAt: 900 });
  captions = applyCaption(captions, said("Good mor"));
  assert.deepEqual(captions.map((caption) => [caption.text, caption.final]), [["Good morning, everyone.", true]], "a late partial never undoes a final");
  captions = applyCaption(captions, { ...said("Hello"), id: "c2", participant: "p2" });
  assert.deepEqual(captions.map((caption) => caption.id), ["c1", "c2"]);
});

test("the agent's speech moves between its states, and a person's voice takes it from speaking to hearing (MA3)", () => {
  assert.equal(mayMove(agentSpeechTransitions, "speaking", "hearing"), true);
  assert.equal(mayMove(agentSpeechTransitions, "hearing", "speaking"), false, "it thinks before it speaks to what it heard");
  assert.equal(mayMove(agentSpeechTransitions, "idle", "speaking"), true, "a host speaks unprompted");
  for (const state of Object.keys(agentSpeechTransitions) as (keyof typeof agentSpeechTransitions)[]) assert.equal(isEnd(agentSpeechTransitions, state), false);
});

test("live messages carry listening, captions and the speech state, each in its shape", () => {
  const live = ajv.compile(callLiveMessageSchema), caption = ajv.compile(captionSchema);
  assert.ok(caption(said("Hi")));
  assert.equal(caption({ ...said("Hi"), speaker: "Ada" }), false, "who spoke is the participant, nothing else");
  assert.ok(live({ type: "listening", listening: { agent: "p9", by: "ada", since: 5 } }));
  assert.ok(live({ type: "listening" }), "off is the state's absence");
  assert.ok(live({ type: "caption", caption: said("Hi") }));
  assert.ok(live({ type: "agent.speech", participant: "p9", state: "speaking", utterance: "u1" }));
  assert.equal(live({ type: "agent.speech", participant: "p9", state: "shouting" }), false);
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
  const { appoint, captions, say, stop } = callAgentCapabilities;
  assert.ok(ajv.validate(appoint.input, { call: "c" }));
  assert.ok(ajv.validate(appoint.input, { call: "c", minutes: 60, lists: { free: ["rtc.agent.say"], ask: [] } }));
  assert.equal(ajv.validate(appoint.input, { call: "c", agent: "someone-elses" }), false, "one appoints one's own agent, so none is named");
  assert.equal(ajv.validate(stop.input, { call: "c", participant: "p" }), false);
  assert.equal(ajv.validate(say.input, { call: "c", text: "" }), false);
  assert.ok(say.leftOut.automation && captions.leftOut.automation);
  for (const definition of callAgentEvents) {
    assert.match(definition.type, EVENT_TYPE);
    assert.doesNotThrow(() => ajv.compile(definition.data), definition.type);
    assert.deepEqual(Object.keys(definition.data.properties as object).filter((field) => /text|caption|words/i.test(field)), [], definition.type);
  }
  assert.equal(new Set(callAgentEvents.map((definition) => definition.type)).size, callAgentEvents.length);
});
