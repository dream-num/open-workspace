import assert from "node:assert/strict";
import { test } from "node:test";
import { readCsvContacts, safeCsvCell, writeGoogleCsv, writeOutlookCsv } from "./csv.ts";

test("safeCsvCell neutralizes direct and leading-whitespace CSV formula injection payloads", () => {
  for (const payload of [
    "=CMD|' /C calc'!A0",
    "+1+1",
    "-2+3",
    "@SUM(A1:A2)",
    " =CMD|' /C calc'!A0",
    "   +1+1",
    "\t-2+3",
    "\n=1+1",
    "\r\n@SUM(1,1)",
    "\u0000=EVIL()",
  ]) {
    const out = safeCsvCell(payload);
    const unquoted = out.startsWith('"') && out.endsWith('"') ? out.slice(1, -1).replaceAll('""', '"') : out;
    assert.ok(unquoted.startsWith("'"), `Expected formula neutralization for ${JSON.stringify(payload)}, got ${JSON.stringify(out)}`);
  }
  assert.equal(safeCsvCell("Ada Lovelace"), "Ada Lovelace");
  assert.equal(safeCsvCell("  Normal note"), "  Normal note");
});

test("Google and Outlook CSV export neutralizes leading-whitespace formulas and round-trips safely", () => {
  const sample = [{
    id: "c1",
    name: { full: " =CMD|test", given: "Ada", family: "Lovelace" },
    emails: ["ada@example.com"],
    phones: [{ value: "+1 415 555 0100", kind: "mobile" as const }],
    addresses: [],
    extraFields: [{ label: "Office", value: "North" }],
    company: "  +Acme",
    title: "\n=Lead",
    notes: "\t@SUM(A1)",
  }];
  const google = writeGoogleCsv(sample);
  assert.ok(google.includes("' =CMD|test"));
  assert.ok(google.includes("'  +Acme"));
  assert.ok(google.includes("'\n=Lead"));
  assert.ok(google.includes("'\t@SUM(A1)"));

  const outlook = writeOutlookCsv(sample);
  assert.ok(outlook.includes("'  +Acme"));
  assert.ok(outlook.includes("'\n=Lead"));

  const parsed = readCsvContacts(google, "google_csv");
  assert.equal(parsed.entries.length, 1);
  assert.deepEqual(parsed.entries[0].details.extraFields, sample[0].extraFields);
  assert.equal(parsed.entries[0].details.company, "+Acme");
  assert.equal(parsed.entries[0].details.notes, "@SUM(A1)");
});
