import assert from "node:assert/strict";
import { test } from "node:test";
import { flowProposal, savedFlow } from "./flow-proposal.ts";

test("the private secretary drafts a flow from a conversational request to make one", () => {
  const prompt = "帮我做一个手动启动的自动化流程，先存成草稿让我预览。";
  const proposal = flowProposal(prompt);
  assert.ok(proposal);
  assert.deepEqual(proposal.input("automation.flow.draft"), { description: prompt });
  assert.equal(flowProposal("这个工作流做了什么？"), undefined);
  assert.equal(flowProposal("帮我做一个日历清单。"), undefined);
  assert.equal(flowProposal("帮我写一个关于自动化的文档。"), undefined);
  assert.equal(flowProposal("帮我写一条介绍这个工作流的通知。"), undefined);
});

test("the assistant offers a preview only for a newly created inactive flow", () => {
  const created = { id: "flow-one", enabled: false };
  assert.deepEqual(savedFlow("automation.flow.create", created, "team"), { workspace: "team", type: "automation.flow", id: "flow-one" });
  assert.equal(savedFlow("automation.flow.get", created, "team"), undefined);
  assert.equal(savedFlow("automation.flow.create", { ...created, enabled: true }, "team"), undefined);
});
