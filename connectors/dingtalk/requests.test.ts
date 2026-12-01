import assert from "node:assert/strict";
import { test } from "node:test";
import { accessToken, conversationId, robotCode, staffId, testCredentials } from "./fixtures.ts";
import { directConversation } from "./receive.ts";
import { dingtalkAuthorized, dingtalkHost, dingtalkIdentified, dingtalkMember, dingtalkOwnConversation, dingtalkRequests, dingtalkSent, memberPage } from "./requests.ts";

const requests = dingtalkRequests(robotCode);
const speaker = { platform: "dingtalk", workspace: "dingtestcorp", user: staffId };
const body = (request: ReturnType<typeof requests.answer>) => {
  assert.equal(request.kind, "request");
  return JSON.parse(request.body);
};

test("an answer to a group is the robot's plain text message to that conversation", () => {
  const request = requests.answer({ conversation: conversationId, text: "**not bold** <a>" });
  assert.equal(request.kind, "request");
  assert.deepEqual([request.method, request.url, request.authorization, request.headers], ["POST", dingtalkHost + "/v1.0/robot/groupMessages/send", "bearer", { "content-type": "application/json" }]);
  assert.deepEqual(JSON.parse(request.body), { robotCode, openConversationId: conversationId, msgKey: "sampleText", msgParam: JSON.stringify({ content: "**not bold** <a>" }) });
});

test("an answer to a direct conversation and a private reply go to the person", () => {
  const agent = { name: "Clover", image: "https://workspace.example.test/rocket.png" };
  const marked = body(requests.answer({ conversation: directConversation + staffId, personalAgent: agent, text: "Done" }));
  assert.deepEqual([marked.userIds, marked.msgKey, JSON.parse(marked.msgParam).content], [[staffId], "sampleText", "Clover\nDone"]);
  for (const request of [requests.answer({ conversation: directConversation + staffId, text: "Answer" }), requests.private({ conversation: conversationId }, speaker, "Answer")]) {
    assert.equal(request.kind === "request" && request.url, dingtalkHost + "/v1.0/robot/oToMessages/batchSend");
    assert.deepEqual(body(request), { robotCode, userIds: [staffId], msgKey: "sampleText", msgParam: JSON.stringify({ content: "Answer" }) });
  }
  assert.deepEqual(requests.private({ conversation: conversationId }, { ...speaker, platform: "slack" }, "Answer"), { kind: "unsupported", feature: "privateReplies" });
});

test("what a robot's plain message cannot do is unsupported", () => {
  const target = { conversation: conversationId };
  assert.deepEqual(requests.answer({ ...target, text: "Answer" }, "test-query-key"), { kind: "unsupported", feature: "editAnswer" });
  assert.deepEqual(requests.state(target, { state: "running", text: "Working" }, "test-query-key"), { kind: "unsupported", feature: "editAnswer" });
  assert.deepEqual(requests.answer({ ...target, thread: "msgtestmessage", text: "Answer" }), { kind: "unsupported", feature: "threads" });
  assert.deepEqual(requests.answer({ ...target, text: "Answer", files: ["file"] }), { kind: "unsupported", feature: "files" });
  assert.deepEqual(requests.answer({ ...target, text: "Answer", links: [{ text: "Plan", url: "https://workspace.example.test/d/plan" }] }), { kind: "unsupported", feature: "links" });
  // A state is a message of its own.
  assert.equal(JSON.parse(body(requests.state(target, { state: "running", text: "Working" })).msgParam).content, "Working");
});

test("the access token is asked for with the Client ID and Secret, and only once the robot code is there too", () => {
  const exchange = requests.authorize(testCredentials);
  assert.ok(!("failed" in exchange));
  assert.equal(exchange.url, dingtalkHost + "/v1.0/oauth2/accessToken");
  assert.deepEqual(JSON.parse(exchange.body), { appKey: testCredentials.clientId, appSecret: testCredentials.clientSecret });
  for (const missing of ["clientId", "clientSecret", "robotCode"]) {
    assert.deepEqual(requests.authorize(Object.fromEntries(Object.entries(testCredentials).filter(([id]) => id !== missing))), { failed: "unknown" });
  }
  assert.deepEqual(dingtalkAuthorized({ status: 200, body: JSON.stringify({ accessToken, expireIn: 7200 }) }), { bearer: accessToken, expiresIn: 7200 });
  assert.deepEqual(dingtalkAuthorized({ status: 400, body: JSON.stringify({ code: "invalidClientIdOrSecret", message: "Invalid clientId or clientSecret" }) }), { failed: "revoked" });
  assert.deepEqual(dingtalkAuthorized({ status: 429, body: "" }), { failed: "rate_limited" });
  assert.deepEqual(dingtalkAuthorized({ status: 200, body: JSON.stringify({ accessToken, expireIn: 0 }) }), { failed: "unknown" });
});

test("the robot is identified by the code the query was asked for, and a code that is not the app's is not", () => {
  const query = requests.identify({ robotCode });
  assert.ok(query.kind === "request");
  assert.deepEqual(dingtalkIdentified({ status: 200, body: JSON.stringify({ pluginInfoList: [] }) }, query), { botUserId: robotCode });
  assert.deepEqual(dingtalkIdentified({ status: 200, body: JSON.stringify({ pluginInfoList: [] }) }), { failed: "unknown" });
  assert.deepEqual(dingtalkIdentified({ status: 400, body: JSON.stringify({ code: "invalidRequest.robotCodeNotMatch" }) }, query), { failed: "unknown" });
  assert.deepEqual(dingtalkIdentified({ status: 200, body: "{}" }, query), { failed: "unknown" });
});

test("DingTalk's answers and refusals", () => {
  const group = requests.answer({ conversation: conversationId, text: "Answer" });
  const person = requests.private({ conversation: conversationId }, speaker, "Answer");
  assert.ok(group.kind === "request" && person.kind === "request");
  assert.deepEqual(dingtalkSent({ status: 200, body: JSON.stringify({ processQueryKey: "test-query-key" }) }, group), { message: "test-query-key" });
  assert.deepEqual(dingtalkSent({ status: 200, body: JSON.stringify({ processQueryKey: "test-query-key", invalidStaffIdList: [], flowControlledStaffIdList: [] }) }, person), { message: "test-query-key" });
  // A message to people succeeds as a call and names the people it did not reach.
  assert.deepEqual(dingtalkSent({ status: 200, body: JSON.stringify({ processQueryKey: "test-query-key", invalidStaffIdList: [staffId] }) }, person), { failed: "not_in_conversation" });
  assert.deepEqual(dingtalkSent({ status: 200, body: JSON.stringify({ processQueryKey: "test-query-key", flowControlledStaffIdList: [staffId] }) }, person), { failed: "rate_limited" });
  const refused = (code: string) => dingtalkSent({ status: 400, body: JSON.stringify({ code, message: "test", requestid: "test-request" }) }, group);
  for (const code of ["send.too.fast", "send.byToken.tooFast", "too.many.group", "too.many.people"]) assert.deepEqual(refused(code), { failed: "rate_limited" });
  for (const code of ["group.disbanded", "invalidParameter.robotCode.empty", "invalid.openConversationId", "staffId.notExisted"]) assert.deepEqual(refused(code), { failed: "not_in_conversation" });
  for (const code of ["template.stopped", "invalidParameter.robotCode.auth"]) assert.deepEqual(refused(code), { failed: "revoked" });
  assert.deepEqual(refused("invalidParameter.token.invalid"), { failed: "unknown" });
  assert.deepEqual(dingtalkSent({ status: 429, body: "" }, group), { failed: "rate_limited" });
  assert.deepEqual(dingtalkSent({ status: 500, body: "<html></html>" }, group), { failed: "unknown" });
});

test("a speaker's membership is asked of the group with their userId, and read from DingTalk's list of its members", () => {
  const mention = { installation: robotCode, speaker, text: "hello", conversation: conversationId, deliveryId: "msgtest", sentAt: 1 };
  const request = requests.membership(mention);
  assert.ok(request.kind === "request");
  assert.deepEqual([request.method, request.url, request.authorization], ["POST", dingtalkHost + "/v1.0/im/innerGroups/members/query", "bearer"]);
  assert.deepEqual(JSON.parse(request.body), { openConversationId: conversationId, userId: staffId, maxResults: memberPage });
  // A direct conversation is addressed by the speaker's own userId: it is theirs, and nothing is asked. One that names
  // another person is not theirs.
  assert.equal(dingtalkOwnConversation({ ...mention, conversation: directConversation + staffId }), true);
  assert.deepEqual(requests.membership({ ...mention, conversation: directConversation + staffId }), { kind: "unsupported", feature: "directMessages" });
  assert.equal(dingtalkOwnConversation({ ...mention, conversation: directConversation + "test-other-staff" }), false);
  assert.equal(dingtalkOwnConversation(mention), false);
  assert.deepEqual(requests.membership({ ...mention, speaker: { ...speaker, platform: "slack" } }), { kind: "unsupported", feature: "threads" });
  const answer = (value: object, status = 200) => dingtalkMember({ status, body: JSON.stringify(value) }, mention);
  assert.equal(answer({ userIds: ["test-other-staff", staffId], hasMore: false }), true);
  assert.equal(answer({ userIds: ["test-other-staff"], hasMore: false }), false);
  assert.equal(answer({ userIds: [], hasMore: false }), false);
  // A page that does not list the speaker while more follow says nothing of them: it is not a no, and not a yes.
  assert.deepEqual(answer({ userIds: ["test-other-staff"], hasMore: true, nextToken: "next" }), { failed: "unknown" });
  // An answer that is not DingTalk's list, or a refusal, proves nothing.
  assert.deepEqual(answer({}), { failed: "unknown" });
  assert.deepEqual(answer({ userIds: [staffId, 7] }), { failed: "unknown" });
  assert.deepEqual(answer({ code: "Forbidden.AccessDenied", message: "denied" }, 403), { failed: "unknown" });
  assert.deepEqual(answer({}, 429), { failed: "rate_limited" });
});
