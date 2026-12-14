import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import { conversationAffinity } from "./gateway.ts";

test("RT1: only buffered conversation writes choose an API owner", () => {
  const request = { method: "POST", headers: { "content-type": "application/json; charset=utf-8" } };
  const body = Buffer.from(JSON.stringify({ id: "m", conversation: "room" }));
  for (const name of ["chat.message.send", "chat.read.mark", "chat.unread.mark"]) {
    const input = { ...request, url: routes.capability(name) + "?format=json" };
    assert.equal(conversationAffinity(input, body), "room");
    assert.equal(conversationAffinity(input, Buffer.from("{")), undefined);
    assert.equal(conversationAffinity(input, Buffer.from('{"conversation": 3}')), undefined);
    assert.equal(conversationAffinity({ ...input, headers: { ...input.headers, "content-encoding": "gzip" } }, body), undefined);
  }
  for (const name of ["chat.message.list", "chat.receipt.list", "files.file.get"]) {
    assert.equal(conversationAffinity({ ...request, url: routes.capability(name) }, body), undefined);
  }
});
