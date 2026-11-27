import assert from "node:assert/strict";
import { test } from "node:test";
import { decrypted, openFeishu, plainBody } from "./encryption.ts";
import { encrypted, mention, signed, testSecret } from "./fixtures.ts";

test("Feishu's published example decrypts with its key", () => {
  // The example on Feishu's "Receive events" page: key "test key", plain text "hello world".
  assert.equal(decrypted("P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=", "test key"), "hello world");
  assert.equal(decrypted("P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=", "another key"), undefined);
});

test("what is not a whole base64 text of whole blocks is not decrypted", () => {
  for (const text of ["", "not base64!", "AAAA", Buffer.alloc(16).toString("base64"), Buffer.alloc(40).toString("base64"), " P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk="]) {
    assert.equal(decrypted(text, "test key"), undefined);
  }
});

test("an encrypted delivery opens to the event it carried, with its headers kept", () => {
  const body = JSON.stringify({ ...mention, note: "☃" }, null, 2);
  const delivery = signed(body);
  assert.notEqual(delivery.rawBody, body);
  assert.deepEqual(openFeishu(delivery, testSecret), { headers: delivery.headers, rawBody: body });
});

test("another key, a body that is not an object and a malformed secret open nothing", () => {
  const delivery = signed(JSON.stringify(mention));
  assert.equal(openFeishu(delivery, "test-verification-token:another key"), undefined);
  for (const secret of ["", "no-colon", ":key", "token:"]) assert.equal(openFeishu(delivery, secret), undefined);
  for (const plain of ["hello world", "[]", "null", '"text"']) {
    const rawBody = encrypted(plain);
    assert.equal(plainBody(rawBody, "test encrypt key"), undefined);
    assert.equal(openFeishu({ headers: {}, rawBody }, testSecret), undefined);
  }
  for (const rawBody of ["{", "[]", '{"encrypt":7}', '{"encrypt":"AAAA"}']) assert.equal(openFeishu({ headers: {}, rawBody }, testSecret), undefined);
});

test("a body that carries no encrypted text is returned as it arrived", () => {
  const delivery = { headers: { "X-Lark-Signature": "kept" }, rawBody: JSON.stringify(mention) };
  assert.equal(openFeishu(delivery, testSecret), delivery);
});

test("an Encrypt Key may contain a colon and spaces", () => {
  const secret = "token:a key: with colons";
  const delivery = signed('{"schema":"2.0"}', undefined, secret);
  assert.equal(openFeishu(delivery, secret)?.rawBody, '{"schema":"2.0"}');
});
