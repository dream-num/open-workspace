import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { agentDelegationSchema, delegationInForce, delegationListProblems, delegationRules, type AgentDelegation } from "./agent-delegation.ts";

const hosting: AgentDelegation = {
  id: "d1", workspace: "acme", place: { type: "rtc.call", id: "call-1" }, role: "host",
  agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, appointedBy: "ada",
  free: ["meet.agent.say", "rtc.participant.restrict", "rtc.call.update"], ask: ["rtc.participant.remove", "rtc.participant.restrict"], never: ["rtc.call.update"],
  source: "consent", startsAt: 1_000, expiresAt: 9_000, revision: 1,
};
const call = { place: hosting.place, agent: "agent-ada", now: 2_000 };

test("a delegation holds from its start to its end, and no longer once it ended (AGH-003, AGH-004)", () => {
  assert.equal(delegationInForce(hosting, 999), false);
  assert.equal(delegationInForce(hosting, 1_000), true);
  assert.equal(delegationInForce(hosting, 9_000), false, "the end itself is outside");
  assert.equal(delegationInForce({ ...hosting, endedAt: 1_500 }, 2_000), false);
});

test("a free act runs without asking only on the delegation's place, by its agent, while it holds (AGH-001)", () => {
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say" }), "free");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.participant.remove" }), "ask");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.call.end" }), "outside", "an act on neither list is the rules' to decide");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", place: { type: "rtc.call", id: "call-2" } }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", place: { type: "chat.conversation", id: "call-1" } }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", agent: "agent-bob" }), "outside");
  assert.equal(delegationRules(hosting, { ...call, capability: "meet.agent.say", now: 9_000 }), "outside");
  assert.equal(delegationRules({ ...hosting, endedAt: 1_500, ended: "stopped" }, { ...call, capability: "meet.agent.say" }), "outside");
});

test("the stricter list wins where an act is on several: a list never widens another (AGH-001)", () => {
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.participant.restrict" }), "ask");
  assert.equal(delegationRules(hosting, { ...call, capability: "rtc.call.update" }), "never");
});

test("an appointer moves an act to a stricter list and never to a laxer one (AGH-030, AGH-171)", () => {
  const offered = { free: ["meet.agent.say", "rtc.participant.restrict"], ask: ["rtc.participant.remove"], never: ["rtc.call.update"] };
  assert.deepEqual(delegationListProblems(offered, offered), []);
  assert.deepEqual(delegationListProblems({ free: ["meet.agent.say"], ask: ["rtc.participant.restrict"], never: ["rtc.participant.remove", "rtc.call.update"] }, offered), [], "stricter is allowed");
  assert.deepEqual(delegationListProblems({ free: [], ask: [], never: [] }, offered), [], "giving less is allowed");
  assert.deepEqual(delegationListProblems({ free: ["rtc.participant.remove"], ask: [], never: [] }, offered), ["rtc.participant.remove is offered as ask and cannot be made free"]);
  assert.deepEqual(delegationListProblems({ free: [], ask: ["rtc.call.update"], never: [] }, offered), ["rtc.call.update is offered as never and cannot be made ask"]);
  assert.deepEqual(delegationListProblems({ free: ["rtc.call.end"], ask: [], never: [] }, offered), ["rtc.call.end is not an act this role is offered"]);
  assert.deepEqual(delegationListProblems({ free: ["meet.agent.say"], ask: ["meet.agent.say"], never: [] }, offered), ["meet.agent.say is on more than one list"]);
  assert.deepEqual(delegationListProblems({ free: ["Remove Everyone"], ask: [], never: [] }, offered), ['"Remove Everyone" is not a capability\'s id']);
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
  assert.equal(validate({ ...hosting, source: "guess" }), false, "where it came from is one of a grant's sources (AGP-020)");
  const { expiresAt: _end, ...endless } = hosting;
  assert.equal(validate(endless), false, "a delegation without an end is not one");
});
