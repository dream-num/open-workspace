import assert from "node:assert/strict";
import { test } from "node:test";
import { parityProblems } from "./parity.mjs";

const capability = "drive.access.grant";
const scenario = "sharing.spec.ts :: a member shares a file";
const inventory = (fields = {}) => {
  const { ids = capability, browser = scenario, state = "done", note = "A reader can open the file." } = fields;
  return `<!-- inventory -->
### Files
| File sharing | [Google](https://support.google.com/drive/) | Drive | ${ids} | ${browser} | ${state} | ${note} |
<!-- end inventory -->`;
};
const evidence = (document, capabilities = [capability], scenarios = [scenario]) =>
  parityProblems(document, new Set(capabilities), new Set(scenarios));

test("a complete row resolves every capability and the collected browser test title", () => {
  assert.deepEqual(evidence(inventory()), []);
  assert.deepEqual(evidence(inventory().replaceAll("\n", "\r\n")), []);
  assert.match(evidence(inventory({ ids: capability + ", drive.missing" })).join(), /unknown capability drive.missing/);
  assert.match(evidence(inventory(), [], [scenario]).join(), /unknown capability/);
  assert.match(evidence(inventory(), [capability], ["sharing.spec.ts :: another case"]).join(), /unknown or skipped browser scenario/);
  assert.match(evidence(inventory({ ids: "—", browser: "—" })).join(), /provide capabilities/);
});

test("a gap needs a state and an exclusion needs the owner's linked reason", () => {
  const gap = { ids: "—", browser: "—", note: "The policy has no acceptance test." };
  for (const state of ["partial", "missing"]) assert.deepEqual(evidence(inventory({ ...gap, state })), []);
  assert.match(evidence(inventory({ ...gap, state: "planned" })).join(), /state/);
  const decision = "[Owner decision](https://github.com/dream-num/open-workspace/issues/42#issuecomment-123)";
  for (const note of ["Excluded", decision]) assert.match(evidence(inventory({ ...gap, state: "out of scope", note })).join(), /reason for exclusion/);
  assert.deepEqual(evidence(inventory({ ...gap, state: "out of scope", note: "Covered by a separate subscription. " + decision })), []);
});

test("an empty, malformed or duplicate row cannot silently disappear", () => {
  const doc = inventory();
  assert.match(evidence("").join(), /Missing parity inventory/);
  assert.match(evidence("<!-- inventory -->\n\n<!-- end inventory -->").join(), /Empty parity inventory/);
  assert.match(evidence(doc.replace("| File sharing", "File sharing")).join(), /Malformed parity row/);
  const row = doc.split("\n")[2];
  assert.match(evidence(doc.replace(row, row + "\n" + row)).join(), /duplicate feature/);
});
