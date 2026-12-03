import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { agentDelegationSchema, delegationInForce, delegationListProblems, delegationRules, type AgentDelegation } from "./agent-delegation.ts";

const hosting: AgentDelegation = {
  id: "d1", workspace: "acme", place: { type: "rtc.call", id: "call-1" }, role: "host",
  agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, appointedBy: "ada",
  free: ["rtc.agent.say", "rtc.participant.restrict"], ask: ["rtc.participant.remove", "rtc.participant.restrict"],
  startsAt: 1_000, expiresAt: 9_000, revision: 1,
};
const call = { place: hosting.place, agent: "agent-ada", now: 2_000 };

test("a delegation holds from its start to its end, and no longer once it ended (AX1)", () => {
  assert.equal(delegationInForce(hosting, 999), false);
  assert.equal(delegationInForce(hosting, 1_000), true);
  assert.equal(delegationInForce(hosting, 9_000), false, "the end itself is outside");
  assert.equal(delegationInForce({ ...hosting, endedAt: 1_500 }, 2_000), false);
});

test("a free act runs without asking only on the delegation's place, by its agent, while it holds (AX1)", () => {
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.agent.say" }), "free");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.participant.remove" }), "ask");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.call.end" }), "outside", "an act on neither list is the rules' to decide");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.agent.say", place: { type: "rtc.call", id: "call-2" } }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.agent.say", place: { type: "chat.conversation", id: "call-1" } }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.agent.say", agent: "agent-bob" }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.agent.say", now: 9_000 }), "outside");
  assert.equal(delegationRules({ ...hosting, endedAt: 1_500, ended: "stopped" }, { ...call, capability: "rtc.agent.say" }), "outside");
});

test("an act on both lists is asked about: a list never widens the other (AX1)", () => {
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.participant.restrict" }), "ask");
});

test("an appointer narrows the offered lists and never widens them (AX1)", () => {
  const offered = { free: ["rtc.agent.say", "rtc.participant.restrict"], ask: ["rtc.participant.remove"] };
  assert.deepEqual(delegationListProblems(offered, offered), []);
  assert.deepEqual(delegationListProblems({ free: ["rtc.agent.say"], ask: ["rtc.participant.restrict", "rtc.participant.remove"] }, offered), [], "free to ask is allowed");
  assert.deepEqual(delegationListProblems({ free: [], ask: [] }, offered), [], "giving less is allowed");
  assert.deepEqual(delegationListProblems({ free: ["rtc.participant.remove"], ask: [] }, offered), ["rtc.participant.remove is asked about first and cannot be made free"]);
  assert.deepEqual(delegationListProblems({ free: ["rtc.call.end"], ask: [] }, offered), ["rtc.call.end is not an act this role is offered"]);
  assert.deepEqual(delegationListProblems({ free: ["rtc.agent.say"], ask: ["rtc.agent.say"] }, offered), ["rtc.agent.say is on both lists"]);
  assert.deepEqual(delegationListProblems({ free: ["Remove Everyone"], ask: [] }, offered), ['"Remove Everyone" is not a capability\'s id']);
});

test("the delegation's schema takes what the type describes and nothing beside it", () => {
  const validate = new Ajv().compile(agentDelegationSchema);
  assert.ok(validate(hosting), JSON.stringify(validate.errors));
  assert.ok(validate({ ...hosting, endedAt: 3_000, ended: "expired" }));
  assert.equal(validate({ ...hosting, place: { type: "drive.file", id: "f" } }), false, "only a call or a conversation is a place");
  assert.equal(validate({ ...hosting, role: "owner" }), false);
  assert.equal(validate({ ...hosting, free: ["not a capability"] }), false);
  assert.equal(validate({ ...hosting, ended: "bored" }), false);
  assert.equal(validate({ ...hosting, secret: "x" }), false);
  const { expiresAt: _end, ...endless } = hosting;
  assert.equal(validate(endless), false, "a delegation without an end is not one");
});
