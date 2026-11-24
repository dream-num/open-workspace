import assert from "node:assert/strict";
import { test } from "node:test";
import { privateDataRefuses } from "./data-policy.ts";

/* The kinds of data an organization keeps on its own machines (A2), as models and outside connections ask it. */

const outside = { name: "Cloud", private: false };
test("data of a kind the organization keeps private goes only to a private destination", () => {
  assert.equal(privateDataRefuses(["documents"], undefined, outside), undefined, "no policy holds nothing back");
  assert.equal(privateDataRefuses(["documents"], [], outside), undefined);
  assert.equal(privateDataRefuses(["typed"], ["documents"], outside), undefined, "another kind passes");
  assert.equal(privateDataRefuses(["documents", "typed"], ["documents"], { name: "Own", private: true }), undefined);
  assert.equal(privateDataRefuses(["documents", "typed"], ["documents", "recordings"], outside),
    "your organization keeps documents on its own servers, and Cloud is not one of them.");
  // What is sent was not said: every kind the policy names counts.
  assert.equal(privateDataRefuses(undefined, ["documents", "recordings"], outside),
    "your organization keeps documents, recordings on its own servers, and Cloud is not one of them.");
});
