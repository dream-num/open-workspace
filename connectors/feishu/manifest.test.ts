import assert from "node:assert/strict";
import { test } from "node:test";
import { feishuConnector } from "./index.ts";

test("the configuration names the address, the event, the scopes and the console's name for each credential (AGP-091)", () => {
  const requestUrl = "https://example.test/workspace-api/chat-platforms/feishu/cli_test_app/events";
  assert.deepEqual(feishuConnector().manifest({ appName: "Workspace", requestUrl }), {
    console: "https://open.feishu.cn/app",
    app: { type: "custom", name: "Workspace", capabilities: ["bot"] },
    events: { delivery: "request_url", request_url: requestUrl, encrypt_key: "required", subscribe: [{ event: "im.message.receive_v1", as: "tenant" }] },
    scopes: { tenant: ["im:message.group_at_msg:readonly", "im:message.p2p_msg:readonly", "im:message:send_as_bot", "im:chat:readonly"] },
    release: "required",
    credentials: { appId: "App ID", appSecret: "App Secret", verificationToken: "Verification Token", encryptKey: "Encrypt Key" },
  });
  const { credentials, manifest } = feishuConnector();
  assert.deepEqual(Object.keys(manifest({ appName: "Workspace", requestUrl }).credentials as object), credentials.map(field => field.id));
  // Before the App ID is entered the address is not known, and the rest is written without it.
  assert.deepEqual(manifest({ appName: "Workspace" }).events, { delivery: "request_url", encrypt_key: "required", subscribe: [{ event: "im.message.receive_v1", as: "tenant" }] });
  assert.equal(feishuConnector(undefined, "lark").manifest({ appName: "Workspace", requestUrl }).console, "https://open.larksuite.com/app");
});

test("only a public HTTPS address without credentials or a fragment is written", () => {
  const { manifest } = feishuConnector();
  for (const url of ["http://example.test", "https://user@example.test", "https://example.test/events#fragment", "not an address"]) {
    assert.throws(() => manifest({ appName: "Workspace", requestUrl: url }), /Feishu request address/);
  }
});
