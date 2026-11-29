import assert from "node:assert/strict";
import { test } from "node:test";
import { discordConversations as channels } from "./conversations.ts";

test("Discord names only an exact company guild text or announcement channel for personal mentions", () => {
  const guild = "123456789012345678", channel = "123456789012345679", user = "223456789012345679";
  const base = `https://discord.com/channels/${guild}/${channel}`;
  assert.deepEqual(channels.link(base), { workspace: guild, conversation: channel });
  for (const side of [base + "/message", base.replace(guild, "@me"), base.replace("discord.com", "discord.com.invalid"), base + "?invite=secret"]) {
    assert.equal(channels.link(side), undefined);
  }
  const read = (value: object, requested = channel) => channels.described({ status: 200, body: JSON.stringify(value) }, requested);
  const data = { type: 0, guild_id: guild, id: channel, name: "sales" };
  for (const type of [0, 5]) assert.deepEqual(read({ ...data, type }), { name: "#sales", workspace: guild });
  for (const type of [1, 2, 10, 11, 12, 15]) assert.deepEqual(read({ ...data, type }), { failed: "not_in_conversation" });
  assert.deepEqual(read(data, user), { failed: "not_in_conversation" });
  assert.deepEqual(read({ ...data, guild_id: undefined }), { failed: "not_in_conversation" });
  const application = channels.mentionAccess!;
  assert.equal(application.includes("9,  " + guild, guild), true);
  assert.equal(application.includes("9," + channel, guild), false);
  const request = application.member(channel, user);
  assert.ok(request.kind === "request" && request.method === "GET" && request.url === `https://discord.com/api/v10/channels/${channel}/permissions/member/${user}`);
  const permissions = (value: unknown) => application.checked({ status: 200, body: JSON.stringify({ permissions: value }) });
  assert.deepEqual(permissions("1024"), { visible: true });
  for (const value of [1024, "0", "8", "4.5", null, "1024".repeat(200)]) assert.deepEqual(permissions(value), { visible: false });
  assert.deepEqual(application.checked({ status: 403, body: '{"code":50001}' }), { failed: "not_in_conversation" });
});
