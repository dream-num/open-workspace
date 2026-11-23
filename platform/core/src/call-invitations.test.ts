import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { callInvitationCapabilities } from "./call-invitations.ts";

const { ringing, join, answer } = callInvitationCapabilities;
const ajv = new Ajv();

test("ringing and answering operate on the caller's own invitations", () => {
  assert.ok(ajv.validate(ringing.input, {}));
  assert.equal(ajv.validate(ringing.input, { user: "someone-else" }), false);
  assert.ok(ajv.validate(answer.input, { call: "c", accept: false }));
  for (const invalid of [{ call: "c" }, { call: "c", accept: "true" }, { call: "c", accept: true, user: "someone-else" }]) {
    assert.equal(ajv.validate(answer.input, invalid), false);
  }
});

test("device sessions specify reconnect, listening and handover, and their one-use grants cannot enter receipts", () => {
  assert.ok(ajv.validate(join.input, { call: "c", endpoint: "my-endpoint", clientKind: "phone-page", handover: true }));
  assert.ok(ajv.validate(join.input, { call: "c", mode: "listen" }));
  assert.equal(ajv.validate(join.input, { call: "c", mode: "presenter" }), false);
  assert.equal(ajv.validate(join.input, { call: "c", endpoint: "" }), false);
  for (const command of [join, answer]) {
    assert.equal(command.oneTimeResult, true);
    assert.equal(command.channels.includes("http"), true);
    assert.ok(command.leftOut.automation);
    assert.doesNotThrow(() => ajv.compile(command.output));
  }
});
