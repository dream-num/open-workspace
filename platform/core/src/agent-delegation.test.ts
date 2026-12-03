import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import {
  agentDelegationSchema, appointmentBindingKey, appointmentOf, delegatedActSchema, delegationInForce, delegationListProblems, delegationRules, offerProblems,
  roleActRuling, startingLists,
  type AgentDelegation, type DelegatedAct,
} from "./agent-delegation.ts";

const hosting: AgentDelegation = {
  id: "d1", workspace: "acme", place: { type: "rtc.call", id: "call-1" }, role: "host",
  agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, appointedBy: "ada",
  free: ["meet.agent.say", "rtc.participant.restrict", "rtc.call.update"], ask: ["rtc.participant.remove", "rtc.participant.restrict"], never: ["rtc.call.update"],
  source: "consent", startsAt: 1_000, expiresAt: 9_000, revision: 1,
};
const call = { place: hosting.place, agent: "agent-ada", marked: "d1", now: 2_000 };
const offer: DelegatedAct[] = [
  { capability: "meet.agent.say", starts: "free", most: "free" },
  { capability: "rtc.participant.remove", starts: "ask", most: "free" },
  { capability: "rtc.participant.admit", starts: "ask", most: "free", guarded: "The host's admission rule names the person." },
  { capability: "meet.meeting.update", starts: "never", most: "never" },
];

test("a delegation holds from its start to its end, and no longer once it ended (AGH-003, AGH-004)", () => {
  assert.equal(delegationInForce(hosting, 999), false);
  assert.equal(delegationInForce(hosting, 1_000), true);
  assert.equal(delegationInForce(hosting, 9_000), false, "the end itself is outside");
  assert.equal(delegationInForce({ ...hosting, endedAt: 1_500 }, 2_000), false);
  const { expiresAt: _end, ...untilRevoked } = hosting;
  assert.equal(delegationInForce(untilRevoked, Number.MAX_SAFE_INTEGER), true, "one without an end holds until it is revoked");
  assert.equal(delegationInForce({ ...untilRevoked, endedAt: 5 }, 2_000), false);
});

test("a free act runs without asking only on the delegation's place, by its agent, while it holds (AGH-001)", () => {
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say" }), "free");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.participant.remove" }), "ask");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.call.end" }), "outside", "an act on no list");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", place: { type: "rtc.call", id: "call-2" } }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", place: { type: "chat.conversation", id: "call-1" } }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", agent: "agent-bob" }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", now: 9_000 }), "outside");
  assert.equal(delegationRules({ ...hosting, endedAt: 1_500, ended: "stopped" }, { ...call, capability: "meet.agent.say" }), "outside");
});

test("another run of the same agent is outside the delegation: only the place's own run is marked with it", () => {
  const { marked: _mark, ...mailRun } = call;
  assert.equal(delegationRules(hosting, { ...mailRun, capability: "rtc.participant.restrict" }), "outside", "a mail run or a chat mention carries no mark");
  assert.equal(delegationRules(hosting, { ...call, marked: "d0", capability: "meet.agent.say" }), "outside", "an earlier call's mark covers nothing here");
});

test("the stricter list wins where an act is on several: a list never widens another (AGH-001)", () => {
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.participant.restrict" }), "ask");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.call.update" }), "never");
});

test("a role's act is refused where its run is an appointment's and no delegation covers the call (AGH-103, HAT-28)", () => {
  const remove = offer[1];
  assert.equal(roleActRuling(remove, { listed: "outside", appointed: true }), "never", "the appointment ended, or the call is for another place");
  assert.equal(roleActRuling(remove, { listed: "ask", appointed: true }), "ask");
  assert.equal(roleActRuling(remove, { listed: "free", appointed: true }), "free");
  assert.equal(roleActRuling(remove, { listed: "never", appointed: true, guard: "free" }), "never", "a guard never lifts a never");
});

test("an agent's ordinary run is left to its ordinary rules, but for an act that is the role's alone", () => {
  const post: DelegatedAct = { capability: "chat.message.send", starts: "free", most: "free" };
  const update: DelegatedAct = { capability: "meet.meeting.update", starts: "never", most: "never" };
  const say: DelegatedAct = { capability: "meet.agent.say", starts: "free", most: "free", only: true };
  // The daily report, a flow's step or a private request: no appointment's run, and the delegations say nothing.
  assert.equal(roleActRuling(post, { listed: "outside", appointed: false }), undefined);
  assert.equal(roleActRuling(update, { listed: "outside", appointed: false }), undefined, "a person asks their agent in private to change a meeting");
  assert.equal(roleActRuling(say, { listed: "outside", appointed: false }), "never", "nobody speaks into a call without an appointment");
  assert.equal(roleActRuling(update, { listed: "never", appointed: true }), "never", "the hosting run never changes the meeting");
});

test("a guarded act is never free without its guard's answer, whatever list it is on (AGH-172, HAT-08)", () => {
  const admit = offer[2];
  assert.equal(roleActRuling(admit, { listed: "free", appointed: true }), "ask", "the host put it on free before the guard exists");
  assert.equal(roleActRuling(admit, { listed: "ask", appointed: true }), "ask");
  assert.equal(roleActRuling(admit, { listed: "free", appointed: true, guard: "free" }), "free", "the host's rule names the person");
  assert.equal(roleActRuling(admit, { listed: "free", appointed: true, guard: "never" }), "never", "anyone else stays waiting");
});

test("a guard's answer takes the list's place, within the act's most and the policy now (AGH-171, HAT-16)", () => {
  const stop: DelegatedAct = { capability: "recording.recording.stop", starts: "ask", most: "free", guarded: "The appointment started the recording." };
  assert.equal(roleActRuling(stop, { listed: "ask", appointed: true, guard: "free" }), "free", "its own recording is stopped without asking");
  assert.equal(roleActRuling(stop, { listed: "ask", appointed: true, guard: "ask" }), "ask", "a person's recording asks");
  assert.equal(roleActRuling({ most: "ask" }, { listed: "ask", appointed: true, guard: "free" }), "ask", "a guard does not pass the act's most");
  // An organization tightens an act during an appointment: the list still says free, and the next call obeys.
  assert.equal(roleActRuling({ most: "ask" }, { listed: "free", appointed: true }), "ask", "the act's most now, with no guard");
  assert.equal(roleActRuling({ most: "free" }, { listed: "free", appointed: true, policy: "never" }), "never");
  assert.equal(roleActRuling({ most: "free" }, { listed: "free", appointed: true, policy: "free" }), "free");
});

test("a run is an appointment's by its mark, or by the binding of its run or of the request it resumes", () => {
  const bindings = new Map([[appointmentBindingKey({ run: "copilot.run:r1" }), "d1"], [appointmentBindingKey({ request: "q9" }), "d2"]]);
  const bound = (key: string) => bindings.get(key);
  assert.equal(appointmentOf({ mark: "d1" }, bound), "d1");
  assert.equal(appointmentOf({ run: "copilot.run:r1" }, bound), "d1", "a run rebuilt field by field has no mark, and is still that run");
  assert.equal(appointmentOf({ request: "q9" }, bound), "d2", "an approved act run again days later resumes its request");
  assert.equal(appointmentOf({ run: "copilot.run:r2", request: "q1" }, bound), undefined, "another run of the same agent is bound to nothing");
  assert.equal(appointmentOf({}, bound), undefined);
  assert.equal(appointmentOf({ mark: "d3", run: "copilot.run:r1" }, bound), "d3", "a mark is the nearer truth");
  assert.notEqual(appointmentBindingKey({ run: "x" }), appointmentBindingKey({ request: "x" }));
  // A binding names the delegation only: whether it is in force is read again, and a covered call needs it to be.
  assert.equal(delegationRules({ ...hosting, endedAt: 1_500, ended: "stopped" }, { ...call, marked: appointmentOf({ run: "copilot.run:r1" }, bound), capability: "meet.agent.say" }), "outside");
});

test("a new appointment starts with each act on its list, and the appointer moves an act up to its most (AGH-030, AGH-171, HAT-58)", () => {
  assert.deepEqual(offerProblems(offer), []);
  const starts = startingLists(offer);
  assert.deepEqual(starts, { free: ["meet.agent.say"], ask: ["rtc.participant.remove", "rtc.participant.admit"], never: ["meet.meeting.update"] });
  assert.deepEqual(delegationListProblems(starts, offer), []);
  assert.deepEqual(delegationListProblems({ free: ["meet.agent.say", "rtc.participant.remove"], ask: ["rtc.participant.admit"], never: ["meet.meeting.update"] }, offer), [], "the host sets removing to allowed");
  assert.deepEqual(delegationListProblems({ free: [], ask: ["meet.agent.say"], never: ["rtc.participant.remove"] }, offer), [], "stricter is always allowed, and so is leaving an act out");
  assert.deepEqual(delegationListProblems({ free: [], ask: ["meet.meeting.update"], never: [] }, offer), ["meet.meeting.update is at most never and cannot be made ask"]);
  assert.deepEqual(delegationListProblems({ free: ["rtc.call.end"], ask: [], never: [] }, offer), ["rtc.call.end is not an act this role is offered"]);
  assert.deepEqual(delegationListProblems({ free: ["meet.agent.say"], ask: ["meet.agent.say"], never: [] }, offer), ["meet.agent.say is on more than one list"]);
  assert.deepEqual(delegationListProblems({ free: ["Remove Everyone"], ask: [], never: [] }, offer), ['"Remove Everyone" is not a capability\'s id']);
});

test("an offer is refused that names an act twice, starts laxer than its most, or starts a guarded act as free", () => {
  assert.deepEqual(offerProblems([offer[0], offer[0]]), ["meet.agent.say is offered twice"]);
  assert.deepEqual(offerProblems([{ capability: "rtc.call.end", starts: "free", most: "ask" }]), ["rtc.call.end starts as free, laxer than its most, ask"]);
  assert.deepEqual(offerProblems([{ capability: "rtc.participant.admit", starts: "free", most: "free", guarded: "The host's rule." }]), ["rtc.participant.admit is guarded and cannot start as free"]);
});

test("the schemas take what the types describe and nothing beside it", () => {
  const ajv = new Ajv();
  const validate = ajv.compile(agentDelegationSchema), act = ajv.compile(delegatedActSchema);
  assert.ok(validate(hosting), JSON.stringify(validate.errors));
  assert.ok(validate({ ...hosting, endedAt: 3_000, ended: "expired" }));
  const { expiresAt: _end, ...untilRevoked } = hosting;
  assert.ok(validate({ ...untilRevoked, role: "spaceAgent", place: { type: "chat.conversation", id: "s1" } }), "a space's appointment may last until revoked");
  assert.ok(validate({ ...hosting, role: "attendee" }));
  assert.equal(validate({ ...hosting, place: { type: "drive.file", id: "f" } }), false, "only a call or a conversation is a place");
  assert.equal(validate({ ...hosting, role: "owner" }), false);
  assert.equal(validate({ ...hosting, free: ["not a capability"] }), false);
  assert.equal(validate({ ...hosting, ended: "bored" }), false);
  assert.equal(validate({ ...hosting, secret: "x" }), false);
  assert.equal(validate({ ...hosting, source: "guess" }), false, "where it came from is one of a grant's sources (AGP-020)");
  for (const each of offer) assert.ok(act(each), JSON.stringify(act.errors));
  assert.equal(act({ capability: "rtc.call.end", starts: "sometimes", most: "free" }), false);
});
