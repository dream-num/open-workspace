import assert from "node:assert/strict";
import { test } from "node:test";
import { FLOATING_CHOICES, opensOnSharing, opensOnTabSwitch } from "./floating-choice.ts";

test("each choice opens picture-in-picture on what Google Meet's setting of the same name opens it on", () => {
  assert.deepEqual(FLOATING_CHOICES.map((choice) => [choice, opensOnTabSwitch(choice), opensOnSharing(choice)]), [
    ["never", false, false],
    ["tabs", true, false],
    ["sharing", false, true],
    ["always", true, true],
  ]);
});
