import assert from "node:assert/strict";
import { test } from "node:test";
import { feishuConnector } from "./index.ts";

test("the configuration names the address, the event, the scopes and where each issued value is entered (AGP-091)", () => {
  const requestUrl = "https://example.test/workspace-api/chat-platforms/feishu/test-tenant/events";
  assert.deepEqual(feishuConnector().manifest({ appName: "Workspace", requestUrl }), {
    console: "https://open.feishu.cn/app",
    app: { type: "custom", name: "Workspace", capabilities: ["bot"] },
    events: { delivery: "request_url", request_url: requestUrl, encrypt_key: "required", subscribe: [{ event: "im.message.receive_v1", as: "tenant" }] },
    scopes: { tenant: ["im:message.group_at_msg:readonly", "im:message.p2p_msg:readonly", "im:message:send_as_bot"] },
    release: "required",
    credentials: { signingSecret: "<Verification Token>:<Encrypt Key>", botToken: "<App ID>:<App Secret>" },
  });
  assert.equal(feishuConnector(undefined, "lark").manifest({ appName: "Workspace", requestUrl }).console, "https://open.larksuite.com/app");
});

test("only a public HTTPS address without credentials or a fragment is written", () => {
  const { manifest } = feishuConnector();
  for (const url of ["http://example.test", "https://user@example.test", "https://example.test/events#fragment", "not an address"]) {
    assert.throws(() => manifest({ appName: "Workspace", requestUrl: url }), /Feishu request address/);
  }
});
