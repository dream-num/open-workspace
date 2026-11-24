import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { peopleCapabilities } from "./people.ts";

test("the directory's capabilities take what the picker and programs send, and refuse the rest", () => {
  const ajv = new Ajv();
  const search = ajv.compile(peopleCapabilities.search.input);
  assert.equal(search({}), true);
  assert.equal(search({ query: "gr", kinds: ["person", "group"], among: ["bob"], recent: ["eve"], limit: 10 }), true);
  assert.equal(search({ kinds: ["user"] }), false);
  assert.equal(search({ limit: 51 }), false);
  assert.equal(search({ workspace: "other" }), false, "the organization is the caller's, never an input");
  const get = ajv.compile(peopleCapabilities.get.input);
  assert.equal(get({ ids: ["bob"] }), true);
  assert.equal(get({ ids: [] }), false);
  const update = ajv.compile(peopleCapabilities.update.input);
  assert.equal(update({ reading: "Wang Xiaoming" }), true);
  assert.equal(update({ reading: "x".repeat(201) }), false);
});
