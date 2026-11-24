import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlowSkill } from "@open-workspace/automation-contracts/agents";
import { cardOf, errorOfRefusal, messageInput, requestOf, rpcCodes, taskOf, versionTaken } from "./mapping.ts";

/*
 * Flows as an A2A 1.0 agent (F4): the card, the requests taken, a message as a flow's input, and a run as a task. The
 * shapes expected here are written from the A2A 1.0 specification, apart from the mapping.
 */

const quote: FlowSkill = { id: "f1", name: "Quote", description: "Quotes an order.", examples: ["3 chairs"], input: { type: "object", required: ["order"], properties: { order: { type: "string" } } }, takesText: true };
const report: FlowSkill = { id: "f2", name: "Report", description: "Writes a report.", examples: [], input: { type: "object", properties: { month: { type: "string" }, team: { type: "string" } } }, takesText: false };
const message = (change: Record<string, unknown> = {}) => ({ message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "3 chairs" }], ...change } });

test("A2A 1.0: the public card names no organization and no flow; the extended card lists the caller's flows as skills", () => {
  const card = cardOf("https://work.example.com");
  assert.deepEqual(card.supportedInterfaces, [{ url: "https://work.example.com/workspace-api/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }]);
  assert.deepEqual(card.capabilities, { streaming: false, pushNotifications: false, extendedAgentCard: true });
  assert.deepEqual(card.skills.map((skill) => skill.id), ["flows"]);
  const extended = cardOf("https://work.example.com", [quote, report]);
  assert.deepEqual(extended.skills.map((skill) => [skill.id, skill.name, (skill as { inputModes?: string[] }).inputModes]), [["f1", "Quote", ["text/plain", "application/json"]], ["f2", "Report", ["application/json"]]]);
});

test("A2A 1.0: requests are JSON-RPC 2.0, and only version 1.0 is spoken", () => {
  assert.deepEqual(requestOf({ jsonrpc: "2.0", id: 7, method: "GetTask", params: { id: "r1" } }), { id: 7, method: "GetTask", params: { id: "r1" } });
  assert.equal((requestOf({ id: 7, method: "GetTask" }) as { error: { code: number } }).error.code, rpcCodes.invalidRequest);
  assert.equal((requestOf([1]) as { error: { code: number } }).error.code, rpcCodes.invalidRequest);
  assert.equal(versionTaken("1.0"), true);
  assert.equal(versionTaken(undefined), false, "a request without the header is read as 0.3");
  assert.equal(versionTaken("0.3"), false);
});

test("A2A 1.0: a message runs the skill it names with its data part, or with its text for a flow that asks for one text", () => {
  assert.deepEqual(messageInput({ ...message({ metadata: { skill: "f1" } }) }, [quote, report]), { skill: quote, input: { order: "3 chairs" } });
  assert.deepEqual(messageInput(message(), [quote]), { skill: quote, input: { order: "3 chairs" } }, "a caller's only skill needs no name");
  assert.deepEqual(messageInput(message({ metadata: { skill: "f2" }, parts: [{ data: { month: "11", team: "a" } }] }), [quote, report]), { skill: report, input: { month: "11", team: "a" } });
  const code = (answer: ReturnType<typeof messageInput>) => "code" in answer ? answer.code : 0;
  assert.equal(code(messageInput(message({ metadata: { skill: "f2" } }), [quote, report])), rpcCodes.invalidParams, "a flow that asks for several values takes them as data");
  assert.equal(code(messageInput(message(), [quote, report])), rpcCodes.invalidParams, "with several skills, the message names one");
  assert.equal(code(messageInput(message({ metadata: { skill: "someone-elses" } }), [quote])), rpcCodes.invalidParams);
  assert.equal(code(messageInput(message({ contextId: "c1" }), [quote])), rpcCodes.unsupportedOperation, "a flow holds no conversation");
  assert.equal(code(messageInput(message({ role: "ROLE_AGENT" }), [quote])), rpcCodes.invalidParams);
  assert.equal(code(messageInput(message({ parts: [{ url: "https://example.com/a.pdf" }] }), [quote])), rpcCodes.contentTypeNotSupported);
});

test("A2A 1.0: a run is a task, its answer an artifact once it is done; a run one may not see is a task that is not there", () => {
  const at = new Date("2026-11-24T09:00:00.000Z");
  assert.deepEqual(taskOf({ id: "r1", state: "done", answer: { total: 240 } }, at), {
    id: "r1", contextId: "r1", status: { state: "TASK_STATE_COMPLETED", timestamp: "2026-11-24T09:00:00.000Z" },
    artifacts: [{ artifactId: "r1:answer", name: "answer", parts: [{ data: { total: 240 }, mediaType: "application/json" }] }],
  });
  assert.deepEqual(taskOf({ id: "r2", state: "failed", error: { code: "forbidden", message: "Ada can no longer edit Orders." } }, at).status, {
    state: "TASK_STATE_FAILED", timestamp: "2026-11-24T09:00:00.000Z", message: { messageId: "r2:status", role: "ROLE_AGENT", parts: [{ text: "Ada can no longer edit Orders.", mediaType: "text/plain" }] },
  });
  assert.equal(taskOf({ id: "r3", state: "waiting", reason: "Waiting for Bob to approve." }).status.state, "TASK_STATE_WORKING");
  assert.equal(taskOf({ id: "r4", state: "suppressed" }).status.state, "TASK_STATE_REJECTED");
  assert.equal(errorOfRefusal(1, "forbidden", "Bob's run", "task").error.code, rpcCodes.taskNotFound);
  assert.equal(errorOfRefusal(1, "forbidden", "Bob's run", "task").error.message, "There is no such task.");
  assert.equal(errorOfRefusal(1, "conflict", "The run is done already.", "task").error.code, rpcCodes.taskNotCancelable);
});
