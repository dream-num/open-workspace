import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { delegationListProblems, namesAgent, offerProblems, personInPerson, startingLists } from "./agent-delegation.ts";
import { isEnd, mayMove } from "./call.ts";
import {
  agentStates, agentTransitions, agentWorks, applyCaption, attendeePassOnText, CALL_AGENT_BOUNDS, CALL_AGENT_DEFAULTS, CALL_AGENT_TARGETS, CALL_ATTEND_DEFAULTS, CALL_PERSON_ONLY, CALL_REFUSES_AGENTS, CALL_ROLE_ACTS,
  callAgentCapabilities, callAgentEvents, callAgentStages, callAgentTurnSchema, callLiveMessageSchema, captionSchema, captionsSince, isAttendeeSpeechAllowed, liveTranscriptSourceSchema, ownShareMs,
  type Caption,
} from "./call-agent.ts";
import { callAgendaCapabilities } from "./call-agenda.ts";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";

const ajv = new Ajv();
const said = (text: string, final = false): Caption => ({ id: "c1", participant: "p1", text, final, startAt: 10 });
const host = startingLists(CALL_ROLE_ACTS.host);

test("a hosting appointment starts as the owner said: speaking, muting, hands and messages free, three acts asked (AGH-170, AGH-171)", () => {
  assert.deepEqual(offerProblems(CALL_ROLE_ACTS.host), []);
  assert.deepEqual(host.free, [
    "meet.agent.say", "rtc.participant.restrict", "rtc.hand.lower", "meet.message.post",
    "meet.agenda.update", "meet.agenda.advance", "meet.agenda.park", "meet.agenda.decide", "meet.hand.next",
    "meet.openquestion.add",
    "meet.present.view", "meet.present.stop", "meet.present.narrate",
    "meet.attendance.set", "meet.attendance.get",
  ]);
  for (const ask of ["rtc.participant.remove", "rtc.call.end", "recording.recording.start"]) assert.ok(host.ask.includes(ask), ask);
  assert.deepEqual(delegationListProblems(host, CALL_ROLE_ACTS.host), []);
  // The host sets removing to allowed (HAT-58); nobody makes it name co-hosts.
  assert.deepEqual(delegationListProblems({ ...host, free: [...host.free, "rtc.participant.remove"], ask: host.ask.filter((id) => id !== "rtc.participant.remove") }, CALL_ROLE_ACTS.host), []);
  assert.equal(delegationListProblems({ ...host, never: [], ask: [...host.ask, "meet.meeting.update"] }, CALL_ROLE_ACTS.host).length, 1);
});

test("admitting and stopping a recording are asked about until a guard has seen whom and whose (AGH-171, AGH-172)", () => {
  const guarded = CALL_ROLE_ACTS.host.filter((act) => "guarded" in act).map((act) => act.capability);
  assert.deepEqual(guarded, ["meet.present.start", "rtc.participant.admit", "recording.recording.stop"]);
  for (const id of guarded) assert.ok(host.ask.includes(id), id);
});

test("the agent never changes the host, its own appointment or its own hearing, and an attending agent has no host act (AGH-013, AGH-103, AGH-192)", () => {
  for (const id of ["meet.meeting.update", ...CALL_REFUSES_AGENTS]) assert.ok(host.never.includes(id), id);
  for (const act of CALL_ROLE_ACTS.host.filter((each) => each.starts === "never")) assert.equal(act.most, "never", act.capability);
  assert.deepEqual(offerProblems(CALL_ROLE_ACTS.attendee), []);
  assert.deepEqual(CALL_ROLE_ACTS.attendee.map((act) => act.capability), ["meet.agent.say"]);
  assert.deepEqual(startingLists(CALL_ROLE_ACTS.attendee), { free: ["meet.agent.say"], ask: [], never: [] });
});

test("who may call: an agent is told apart from its person, and a person in person from an app (AGH-013, AGH-026)", () => {
  const ada = { id: "ada", name: "Ada", kind: "person" as const };
  assert.equal(namesAgent({ actor: ada }), false);
  assert.equal(namesAgent({ actor: { ...ada, agent: { id: "agent-ada", name: "Mochi" } } }), true);
  assert.equal(namesAgent({ actor: { id: "svc", name: "Helper", kind: "service" } }), true);
  assert.equal(personInPerson({ actor: ada }), true);
  assert.equal(personInPerson({ actor: { ...ada, agent: { id: "agent-ada", name: "Mochi" } } }), false);
  assert.equal(personInPerson({ actor: ada, delegation: { grant: "g" } as never }), false, "an app acting for the person is not the person reading");
  const ids = [...Object.values(callAgentCapabilities), ...Object.values(callAgendaCapabilities)].map((definition) => definition.id);
  for (const id of [...CALL_REFUSES_AGENTS, ...CALL_PERSON_ONLY]) assert.ok(ids.includes(id), id);
});

test("the bounds are the requirements', and the leases let a stop and a takeover land within them (AGH-300 to AGH-305)", () => {
  assert.deepEqual([CALL_AGENT_BOUNDS.turnP95Ms, CALL_AGENT_BOUNDS.ownShareP95Ms, CALL_AGENT_BOUNDS.bargeP95Ms, CALL_AGENT_BOUNDS.stopSeconds, CALL_AGENT_BOUNDS.takeoverSeconds], [2500, 300, 300, 5, 10]);
  assert.equal(CALL_AGENT_DEFAULTS.hostingMinutes, 24 * 60);
  assert.ok(CALL_AGENT_DEFAULTS.renewSeconds * 3 <= CALL_AGENT_DEFAULTS.leaseSeconds, "a lease is renewed well within its length");
  assert.ok(CALL_AGENT_DEFAULTS.leaseSeconds + CALL_AGENT_DEFAULTS.renewSeconds <= CALL_AGENT_BOUNDS.takeoverSeconds, "a lost holder is replaced within the bound");
  // The media service checks leases once a second, and a renewal may be in flight when a stop is made.
  assert.ok(CALL_AGENT_BOUNDS.agentMediaLeaseSeconds + 1 + 1 <= CALL_AGENT_BOUNDS.stopSeconds, "an undelivered stop still lands in time");
  assert.ok(CALL_AGENT_BOUNDS.agentMediaRenewSeconds * 3 <= CALL_AGENT_BOUNDS.agentMediaLeaseSeconds, "the agent endpoint's own renewal is well within its lease");
  assert.equal(CALL_AGENT_TARGETS.turn.p95, CALL_AGENT_BOUNDS.turnP95Ms);
  assert.equal(CALL_AGENT_TARGETS.barge.p95, CALL_AGENT_BOUNDS.bargeP95Ms);
  assert.ok(CALL_AGENT_TARGETS.endpoint.p95 >= CALL_AGENT_TARGETS.recognize.p95, "a turn is not decided before its final text");
});

test("the workspace's own share takes away the larger of the pause and the recognition, never both (AGH-300)", () => {
  const engines = { recognizeMs: 200, thinkMs: 500, synthesizeMs: 300 };
  assert.equal(ownShareMs({ stages: { turn: 1700 } }, engines), 200, "the pause of 700 ms covers a recognition of 200");
  assert.equal(ownShareMs({ stages: { turn: 1700 } }, { ...engines, recognizeMs: 900 }), 0, "a slow recognition is the wait");
  assert.equal(ownShareMs({ stages: { turn: 2000 } }, { ...engines, recognizeMs: 700 }), 500, "overhead is not hidden behind an overlap");
  assert.equal(ownShareMs({ stages: { turn: 1700 } }, engines, 500), 400, "the pause is a setting");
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

test("whoever joins late is given what follows, never what was said before (AGH-011)", () => {
  const captions = [said("Before"), { ...said("At"), id: "c2", startAt: 50 }, { ...said("After"), id: "c3", startAt: 90 }];
  assert.deepEqual(captionsSince(captions, 50).map((caption) => caption.text), ["At", "After"]);
  assert.deepEqual(captionsSince(captions, 0).length, 3);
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

test("live messages carry who hears, captions and the agent's state, and a block is a code, never a text", () => {
  const live = ajv.compile(callLiveMessageSchema), caption = ajv.compile(captionSchema);
  assert.ok(caption(said("Hi")));
  assert.ok(caption({ ...said("Welcome, everyone."), byAgent: true }), "what an agent said is marked");
  assert.equal(caption({ ...said("Hi"), speaker: "Ada" }), false, "who spoke is the participant, nothing else");
  assert.ok(live({ type: "listening", listening: [{ participant: "p9", by: "ada", since: 5, notes: true }, { participant: "p8", by: "carol", since: 6, notes: false }] }), "a hosting and an attending agent may both hear");
  assert.ok(live({ type: "listening", listening: [] }), "nobody hears");
  assert.ok(live({ type: "caption", caption: said("Hi") }));
  assert.ok(live({ type: "agent.state", participant: "p9", state: "speaking", utterance: "u1" }));
  assert.ok(live({ type: "agent.state", participant: "p9", state: "blocked", blocked: "no_speech" }));
  assert.ok(live({ type: "sources.updated", answer: "a1", at: 42 }), "sources panel live update");
  assert.equal(live({ type: "agent.state", participant: "p9", state: "blocked", blocked: "Could not open salaries.xlsx" }), false);
  assert.equal(live({ type: "agent.state", participant: "p9", state: "shouting" }), false);
  assert.equal(live({ type: "caption" }), false);
});

test("a kept live transcript names its call, its owner and its appointment, and no recording (AGH-114)", () => {
  const source = ajv.compile(liveTranscriptSourceSchema);
  assert.ok(source({ call: "c", origin: { type: "meet.meeting", id: "m" }, owner: "ada", delegation: "d1", startedAt: 1, endedAt: 9 }));
  assert.equal(source({ call: "c", origin: { type: "meet.meeting", id: "m" }, delegation: "d1", startedAt: 1 }), false, "it has an owner");
  assert.equal(source({ call: "c", origin: { type: "meet.meeting", id: "m" }, owner: "ada", delegation: "d1", startedAt: 1, recordingRef: "r" }), false);
});

test("a turn's record holds only the stages there are", () => {
  const turn = ajv.compile(callAgentTurnSchema);
  assert.ok(turn({ call: "c", utterance: "u", at: 1, stages: { endpoint: 720, think: 800, turn: 1700 } }));
  assert.equal(turn({ call: "c", utterance: "u", at: 1, stages: { nap: 1 } }), false);
  assert.deepEqual(Object.keys(CALL_AGENT_TARGETS).sort(), [...callAgentStages].sort());
  for (const stage of callAgentStages) assert.ok(CALL_AGENT_TARGETS[stage].p50 <= CALL_AGENT_TARGETS[stage].p95, stage);
});

test("every capability and event is named by the rules, its schemas compile, and no event carries speech", () => {
  for (const definition of Object.values(callAgentCapabilities)) {
    assert.match(definition.id, CAPABILITY_ID);
    assert.equal(definition.module, definition.id.split(".")[0]);
    assert.doesNotThrow(() => ajv.compile(definition.input), definition.id);
    assert.doesNotThrow(() => ajv.compile(definition.output), definition.id);
  }
  const { appoint, say, stop } = callAgentCapabilities;
  assert.ok(ajv.validate(appoint.input, { call: "c" }));
  assert.ok(ajv.validate(appoint.input, { meeting: "m", series: true, hear: true, notes: true }), "appointed before the meeting, for its series, with notes");
  assert.ok(ajv.validate(appoint.input, { call: "c", lists: { free: ["meet.agent.say"], ask: [], never: ["rtc.call.end"] } }));
  for (const definition of Object.values(callAgentCapabilities)) {
    for (const keyword of ["oneOf", "anyOf", "allOf"]) assert.equal(keyword in definition.input, false, `${definition.id} exposes top-level ${keyword}`);
  }
  assert.equal(ajv.validate(appoint.input, { call: "c", agent: "someone-elses" }), false, "one appoints one's own agent, so none is named (AGH-002)");
  assert.equal(ajv.validate(stop.input, { call: "c", participant: "p" }), false);
  assert.equal(ajv.validate(say.input, { call: "c", text: "" }), false);
  assert.ok(ajv.validate(say.input, { call: "c", text: "It is 12 percent.", sources: [{ workspace: "acme", type: "drive.file", id: "plan" }], audience: "r7" }));
  assert.deepEqual(Object.values(callAgentCapabilities).map((definition) => definition.id).sort(), [
    "meet.agent.appoint", "meet.agent.ask", "meet.agent.floor", "meet.agent.get", "meet.agent.hold", "meet.agent.resume", "meet.agent.say", "meet.agent.stop", "meet.agent.update",
    "meet.attendee.agent.availability", "meet.attendee.agent.set", "meet.attendee.notes.get", "meet.attendee.notes.list",
    "meet.call.answer.agent", "meet.captions.list", "meet.captions.set", "meet.listening.set", "meet.openquestion.add", "meet.sources.list",
  ]);
  assert.ok(ajv.validate(appoint.input, { call: "c", role: "attending", update: "Design review is ready." }), "attending agents may join alongside the host with a prepared update");
  assert.ok(ajv.validate(callAgentCapabilities.attendeeSet.input, { meeting: "m", enabled: true, update: "Shipping Friday." }));
  assert.ok(ajv.validate(callAgentCapabilities.attendeeNotesGet.input, { call: "c" }));
  assert.ok(ajv.validate(callAgentCapabilities.attendeeNotesList.input, { limit: 10 }));
  assert.ok(ajv.validate(stop.input, { call: "c", role: "attending" }));
  assert.ok(ajv.validate(callAgentCapabilities.floor.input, { call: "c", delegation: "dlg-1" }));
  assert.ok(ajv.validate(callAgentCapabilities.floor.input, { call: "c", release: true }));
  for (const definition of callAgentEvents) {
    assert.match(definition.type, EVENT_TYPE);
    assert.doesNotThrow(() => ajv.compile(definition.data), definition.type);
    assert.deepEqual(Object.keys(definition.data.properties as object).filter((field) => /text|caption|words/i.test(field)), [], definition.type);
  }
  assert.equal(new Set(callAgentEvents.map((definition) => definition.type)).size, callAgentEvents.length);
});

test("captions and the agent's voice are no tools, and what sends speech or text to a model says that it leaves (AGH-026, AGH-045)", () => {
  const { appoint, ask, attendeeSet, attendeeNotesGet, attendeeNotesList, floor, get, update, hold, resume, stop, captions, captionList, listen, say, sources, noteOpenQuestion } = callAgentCapabilities;
  for (const definition of [get, ask, attendeeNotesGet, attendeeNotesList, floor, sources, noteOpenQuestion]) assert.deepEqual([...definition.channels], ["http", "mcp", "cli", "automation"], definition.id);
  for (const definition of [appoint, update, hold, resume, stop, listen, attendeeSet]) {
    assert.deepEqual([...definition.channels], ["http", "mcp", "automation"], `${definition.id}: the command line signs in as an app, which is refused`);
    assert.ok(definition.leftOut.cli.length >= 30, definition.id);
  }
  assert.deepEqual([...say.channels], ["http", "cli"]);
  assert.ok(say.leftOut.mcp.length >= 30 && say.leftOut.automation.length >= 30);
  assert.ok(say.acts.some((act) => act.act === "speak") && say.acts.every((act) => act.act !== "participate"), "an app granted to take part in calls does not make the agent speak");
  assert.equal(CALL_ROLE_ACTS.host.find((act) => act.capability === "meet.agent.say")?.only, true, "speaking is the role's alone");
  for (const definition of [captions, captionList]) {
    assert.deepEqual([...definition.channels], ["http"], `${definition.id}: the command line signs in as an app, which is refused`);
    assert.ok(definition.leftOut.mcp.length >= 30 && definition.leftOut.cli.length >= 30 && definition.leftOut.automation.length >= 30, definition.id);
  }
  for (const definition of [captions, captionList]) {
    assert.ok(definition.acts.every((act) => act.act !== "read" && act.act !== "participate"), `${definition.id} has an act a grant to read or take part in a call does not cover`);
    assert.ok(definition.acts.some((act) => act.act === "transcribe" && act.resource === "rtc.call"), definition.id);
  }
  for (const definition of [captions, listen, say]) {
    assert.equal(definition.openWorld, true, definition.id);
    assert.ok(definition.acts.some((act) => act.reaches?.includes("outside")), definition.id);
    assert.ok(definition.acts.some((act) => act.act === "spend" && act.resource === "models.use"), definition.id);
  }
});

test("an attending agent may only speak its person's prepared update verbatim or pass a question on (AGH-192, HAT-66)", () => {
  assert.equal(CALL_ATTEND_DEFAULTS.maxUpdateCharacters, 1000);
  assert.deepEqual(isAttendeeSpeechAllowed("Q4 budget is approved.", { preparedUpdate: "Q4 budget is approved.", personName: "Carol" }), { allowed: true, kind: "update" });
  assert.deepEqual(isAttendeeSpeechAllowed("  Q4   budget is approved.  ", { preparedUpdate: "Q4 budget is approved.", personName: "Carol" }), { allowed: true, kind: "update" });
  assert.deepEqual(isAttendeeSpeechAllowed(attendeePassOnText("Carol"), { preparedUpdate: "Q4 budget is approved.", personName: "Carol" }), { allowed: true, kind: "pass_on" });
  assert.deepEqual(isAttendeeSpeechAllowed(attendeePassOnText("Carol", "zh-CN"), { preparedUpdate: "Q4 budget is approved.", personName: "Carol" }), { allowed: true, kind: "pass_on" });
  assert.deepEqual(isAttendeeSpeechAllowed("Carol commits to delivering the launch by Tuesday.", { preparedUpdate: "Q4 budget is approved.", personName: "Carol" }), { allowed: false });
  assert.deepEqual(isAttendeeSpeechAllowed("I vote yes on option A.", { preparedUpdate: "Q4 budget is approved.", personName: "Carol" }), { allowed: false });
  assert.deepEqual(isAttendeeSpeechAllowed("Q4 budget is approved.", { preparedUpdate: "Q4 budget is approved.", personName: "Carol", passOn: true }), { allowed: false });
});
