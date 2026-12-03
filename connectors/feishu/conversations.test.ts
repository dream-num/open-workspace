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
