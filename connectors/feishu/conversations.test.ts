import assert from "node:assert/strict";
import { test } from "node:test";
import { feishuConversations, feishuLink } from "./conversations.ts";

test("a Feishu group's link that opens it names the group; a join link does not", () => {
  assert.deepEqual(feishuLink("feishu")("https://applink.feishu.cn/client/chat/open?openChatId=oc_0123abcd"), { conversation: "oc_0123abcd" });
  assert.deepEqual(feishuLink("lark")("https://applink.larksuite.com/client/chat/open?openChatId=oc_0123abcd"), { conversation: "oc_0123abcd" });
  for (const refused of ["https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=abc", "https://applink.larksuite.com/client/chat/open?openChatId=oc_0123abcd",
    "http://applink.feishu.cn/client/chat/open?openChatId=oc_0123abcd", "https://applink.feishu.cn/client/chat/open?openChatId=ou_person"]) {
    assert.equal(feishuLink("feishu")(refused), undefined, refused);
  }
});

test("Feishu's groups are read and listed on the service's own host", () => {
  const lark = feishuConversations("lark");
  const described = lark.describe("oc_0123abcd");
  assert.ok(described.kind === "request" && described.url === "https://open.larksuite.com/open-apis/im/v1/chats/oc_0123abcd");
  assert.deepEqual(lark.described({ status: 200, body: JSON.stringify({ code: 0, data: { name: "Sales" } }) }), { name: "Sales" });
  for (const platform of ["feishu", "lark"] as const) {
    const api = feishuConversations(platform);
    const visibility = (external?: boolean) => api.described({ status: 200, body: JSON.stringify({ code: 0, data: { name: "Sales", external } }) });
    assert.deepEqual(visibility(false), { name: "Sales", internalRoster: true });
    assert.deepEqual(visibility(true), { name: "Sales" });
    assert.deepEqual(visibility(), { name: "Sales" });
  }
  assert.deepEqual(lark.described({ status: 400, body: JSON.stringify({ code: 232009 }) }), { failed: "not_in_conversation" });
  // An app without im:chat:readonly is told it lacks a permission.
  assert.deepEqual(lark.described({ status: 400, body: JSON.stringify({ code: 99991672, msg: "Access denied. One of the following scopes is required: [im:chat:readonly]" }) }), { failed: "missing_permission" });
  assert.equal(lark.accepts("oc_0123abcd"), true);
  for (const id of ["ou_person", "oc_", "oc_0123/../x"]) assert.equal(lark.accepts(id), false, id);
  assert.deepEqual(lark.listed!({ status: 200, body: JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_0001", name: "Sales" }, { chat_id: "x", name: "No" }], has_more: true, page_token: "p2" } }) }),
    { conversations: [{ id: "oc_0001", name: "Sales" }], next: "p2" });
  assert.equal(feishuConversations("feishu").name, "Feishu");
});

for (const platform of ["feishu", "lark"] as const) {
  test(platform + " reads the current group's display names and app-scoped IDs without contact permissions", () => {
    const roster = feishuConversations(platform).members!;
    const req = roster.list("oc_a123", "page+2");
    assert.ok(req.kind === "request");
    const url = new URL(req.url);
    assert.equal(url.pathname, "/open-apis/im/v1/chats/oc_a123/members");
    assert.equal(url.searchParams.get("member_id_type"), "open_id");
    assert.equal(url.searchParams.get("page_token"), "page+2");
    const read = (data: object) => roster.read({ status: 200, body: JSON.stringify({ code: 0, data }) });
    assert.deepEqual(read({ items: [{ member_id_type: "open_id", member_id: "ou_02", name: "Grace" }], has_more: true, page_token: "second" }),
      { members: ["Grace (ou_02)"], people: [{ id: "ou_02", name: "Grace" }], next: "second" });
    assert.deepEqual(read({ items: [{ member_id_type: "open_id", member_id: "ou_03" }], has_more: false }), { members: ["ou_03"], people: [] });
    assert.deepEqual(read({ items: [], has_more: true }), { failed: "unknown" });
    assert.deepEqual(read({ items: [{ member_id_type: "user_id", member_id: "private" }], has_more: false }), { failed: "unknown" });
  });
}

test("Feishu and Lark pairedText.revised distinguishes recall refusals from transient failures", () => {
  for (const platform of ["feishu", "lark"] as const) {
    const revised = feishuConversations(platform).pairedText!.revised;
    const label = platform === "lark" ? "Lark" : "Feishu";
    assert.deepEqual(revised({ status: 200, body: JSON.stringify({ code: 0 }) }, "oc_1", "om_1", true), { sent: true });
    assert.deepEqual(revised({ status: 400, body: JSON.stringify({ code: 230011, msg: "message has been deleted" }) }, "oc_1", "om_1", true), { sent: true });
    assert.deepEqual(revised({ status: 400, body: JSON.stringify({ code: 230110, msg: "message recalled" }) }, "oc_1", "om_1", false), { sent: false });
    // Non-retriable recall refusals (e.g., past Feishu's 24h bot recall window) surface a reason without throwing retriably.
    assert.deepEqual(
      revised({ status: 400, body: JSON.stringify({ code: 230018, msg: "The message cannot be recalled after 24 hours." }) }, "oc_1", "om_1", true),
      { sent: false, reason: "The message cannot be recalled after 24 hours." },
    );
    assert.deepEqual(
      revised({ status: 200, body: JSON.stringify({ code: 230027 }) }, "oc_1", "om_1", true),
      { sent: false, reason: `${label} error 230027` },
    );
    // Edit failures keep returning PlatformFailure.
    assert.deepEqual(
      revised({ status: 400, body: JSON.stringify({ code: 230018, msg: "cannot edit" }) }, "oc_1", "om_1", false),
      { failed: "unknown" },
    );
    // Rate limits, missing permissions, revocations, membership errors and 5xx stay PlatformFailure.
    assert.deepEqual(revised({ status: 400, body: JSON.stringify({ code: 230020, msg: "rate limited" }) }, "oc_1", "om_1", true), { failed: "rate_limited" });
    assert.deepEqual(revised({ status: 429, body: JSON.stringify({ code: 99991400 }) }, "oc_1", "om_1", true), { failed: "rate_limited" });
    assert.deepEqual(revised({ status: 400, body: JSON.stringify({ code: 99991672 }) }, "oc_1", "om_1", true), { failed: "missing_permission" });
    assert.deepEqual(revised({ status: 400, body: JSON.stringify({ code: 99991662 }) }, "oc_1", "om_1", true), { failed: "revoked" });
    assert.deepEqual(revised({ status: 400, body: JSON.stringify({ code: 230002 }) }, "oc_1", "om_1", true), { failed: "not_in_conversation" });
    assert.deepEqual(revised({ status: 500, body: "internal error" }, "oc_1", "om_1", true), { failed: "unknown" });
  }
});
