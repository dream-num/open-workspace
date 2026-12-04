import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { audienceChecks, audienceGuests, audienceSchema, audienceStill, audienceVerdictSchema, readableByAll, type Audience, type AudienceVerdict } from "./audience.ts";

const room: Audience = {
  workspace: "acme", place: { type: "rtc.call", id: "call-1" }, revision: "r7",
  principals: [{ id: "ada", role: "member" }, { id: "bob", role: "admin" }, { id: "gus", role: "guest" }],
};
const file = (id: string) => ({ workspace: "acme", type: "drive.file", id });
const verdicts: AudienceVerdict[] = [
  { resource: file("plan"), readable: true }, { resource: file("salaries"), readable: false, reason: "unreadable" }, { resource: file("agenda"), readable: true },
];

test("a guest is a principal like the others, and is counted (AX2)", () => {
  assert.deepEqual(audienceGuests(room).map((principal) => principal.id), ["gus"]);
  assert.equal(audienceChecks(room, 40), 120);
  assert.equal(audienceChecks(room, -1), 0);
});

test("only what everyone may read is used, in the order asked (AX2)", () => {
  assert.deepEqual(readableByAll(verdicts).map((resource) => resource.id), ["plan", "agenda"]);
});

test("an answer is given only if its sources are readable and the audience is the one checked (AX2)", () => {
  const safe = verdicts.filter((verdict) => verdict.readable);
  assert.equal(audienceStill({ revision: "r7", verdicts: safe }, room), true);
  assert.equal(audienceStill({ revision: "r6", verdicts: safe }, room), false, "someone joined since");
  assert.equal(audienceStill({ revision: "r7", verdicts }, room), false, "one source is not for everyone");
});

test("the schemas take an audience and a verdict, and a verdict never names a person", () => {
  const ajv = new Ajv();
  const audience = ajv.compile(audienceSchema), verdict = ajv.compile(audienceVerdictSchema);
  assert.ok(audience(room), JSON.stringify(audience.errors));
  assert.equal(audience({ ...room, place: { type: "drive.folder", id: "f" } }), false);
  assert.equal(audience({ ...room, principals: [{ id: "eve", role: "visitor" }] }), false);
  for (const entry of verdicts) assert.ok(verdict(entry), JSON.stringify(verdict.errors));
  assert.equal(verdict({ ...verdicts[1], principal: "gus" }), false, "who could not read is never said");
  assert.equal(verdict({ ...verdicts[1], reason: "secret" }), false);
});
