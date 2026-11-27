import assert from "node:assert/strict";
import { test } from "node:test";
import { decrypted, openFeishu, plainBody } from "./encryption.ts";
import { encrypted, encryptKey, mention, signed, testCredentials } from "./fixtures.ts";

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
  assert.deepEqual(openFeishu(delivery, testCredentials), { headers: delivery.headers, rawBody: body });
});

test("another key, a body that is not an object and credentials without the key open nothing", () => {
  const delivery = signed(JSON.stringify(mention));
  assert.equal(openFeishu(delivery, { encryptKey: "another key" }), undefined);
  for (const other of [{}, { encryptKey: "" }, { verificationToken: encryptKey }] as Record<string, string>[]) assert.equal(openFeishu(delivery, other), undefined);
  for (const plain of ["hello world", "[]", "null", '"text"']) {
    const rawBody = encrypted(plain);
    assert.equal(plainBody(rawBody, encryptKey), undefined);
    assert.equal(openFeishu({ headers: {}, rawBody }, testCredentials), undefined);
  }
  for (const rawBody of ["{", "[]", '{"encrypt":7}', '{"encrypt":"AAAA"}']) assert.equal(openFeishu({ headers: {}, rawBody }, testCredentials), undefined);
});

test("a body that carries no encrypted text is returned as it arrived", () => {
  const delivery = { headers: { "X-Lark-Signature": "kept" }, rawBody: JSON.stringify(mention) };
  assert.equal(openFeishu(delivery, testCredentials), delivery);
});

test("an Encrypt Key is taken as it was typed, with its spaces and punctuation", () => {
  const key = " a key: with colons ";
  const delivery = signed('{"schema":"2.0"}', undefined, key);
  assert.equal(openFeishu(delivery, { encryptKey: key })?.rawBody, '{"schema":"2.0"}');
  assert.equal(openFeishu(delivery, { encryptKey: key.trim() }), undefined);
});
