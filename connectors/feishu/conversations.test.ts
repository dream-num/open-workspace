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
  assert.deepEqual(lark.described({ status: 400, body: JSON.stringify({ code: 232009 }) }), { failed: "not_in_conversation" });
  // An app without im:chat:readonly is told it lacks a permission.
  assert.deepEqual(lark.described({ status: 400, body: JSON.stringify({ code: 99991672, msg: "Access denied. One of the following scopes is required: [im:chat:readonly]" }) }), { failed: "missing_permission" });
  assert.equal(lark.accepts("oc_0123abcd"), true);
  for (const id of ["ou_person", "oc_", "oc_0123/../x"]) assert.equal(lark.accepts(id), false, id);
  assert.deepEqual(lark.listed!({ status: 200, body: JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_0001", name: "Sales" }, { chat_id: "x", name: "No" }], has_more: true, page_token: "p2" } }) }),
    { conversations: [{ id: "oc_0001", name: "Sales" }], next: "p2" });
  assert.equal(feishuConversations("feishu").name, "Feishu");
});
