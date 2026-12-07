import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractTemporalValidity,
  parseTemporalPoint,
  resolveBitemporalWindow,
  validIntervalsOverlap,
} from "./bitemporal.ts";

test("parseTemporalPoint accepts ISO-8601 dates, timestamps, and epoch ms while rejecting invalid values", () => {
  assert.equal(parseTemporalPoint("2026-10-01", "start"), Date.UTC(2026, 9, 1, 0, 0, 0));
  assert.equal(parseTemporalPoint("2026-09-30", "query"), Date.UTC(2026, 8, 30, 23, 59, 59, 999));
  assert.equal(parseTemporalPoint("2026-09-30T12:30:00Z", "query"), Date.UTC(2026, 8, 30, 12, 30, 0));
  assert.equal(parseTemporalPoint(1790812800000, "start"), 1790812800000);
  assert.throws(() => parseTemporalPoint("not-a-date", "query"), /Invalid ISO-8601 timestamp/);
  assert.throws(() => parseTemporalPoint("Oct 1 2026", "query"), /Invalid ISO-8601 timestamp/);
  assert.throws(() => parseTemporalPoint("2026", "query"), /Invalid ISO-8601 timestamp/);
  assert.throws(() => parseTemporalPoint("2026-02-31T00:00:00Z", "query"), /Invalid ISO-8601 timestamp/);
  assert.throws(() => parseTemporalPoint(-1, "query"), /non-negative finite/);
});

test("resolveBitemporalWindow follows default, asOf-only, knownAt-only, and combined semantics (BP68 U.3)", () => {
  const now = Date.UTC(2026, 10, 10);
  const sep30End = Date.UTC(2026, 8, 30, 23, 59, 59, 999);
  const nov4End = Date.UTC(2026, 10, 4, 23, 59, 59, 999);

  assert.deepEqual(resolveBitemporalWindow({}, now), { validAt: now, knownAt: now, historical: false });
  assert.deepEqual(resolveBitemporalWindow({ asOf: "2026-09-30" }, now), { validAt: sep30End, knownAt: now, historical: true });
  assert.deepEqual(resolveBitemporalWindow({ knownAt: "2026-11-04" }, now), { validAt: nov4End, knownAt: nov4End, historical: true });
  assert.deepEqual(
    resolveBitemporalWindow({ asOf: "2026-09-30", knownAt: "2026-11-04" }, now),
    { validAt: sep30End, knownAt: nov4End, historical: true },
  );
});

test("extractTemporalValidity parses English, ISO, and Chinese effective/until expressions with fallback (BP68 U.2)", () => {
  const fallback = Date.UTC(2026, 7, 15);

  const en1 = extractTemporalValidity("Enterprise pricing is $55/seat effective 1 October 2026.", fallback);
  assert.equal(en1.explicitValidFrom, true);
  assert.equal(en1.validFrom, Date.UTC(2026, 9, 1));
  assert.equal(en1.validTo, null);

  const en2 = extractTemporalValidity("Standard discount applies effective January 1, 2026 until 31 December 2026.", fallback);
  assert.equal(en2.explicitValidFrom, true);
  assert.equal(en2.explicitValidTo, true);
  assert.equal(en2.validFrom, Date.UTC(2026, 0, 1));
  // Inclusive end ("until 31 December 2026") becomes exclusive start of next UTC day (2027-01-01).
  assert.equal(en2.validTo, Date.UTC(2027, 0, 1));

  const iso = extractTemporalValidity("Contract renewal starts from 2026-10-01 through 2027-09-30.", fallback);
  assert.equal(iso.explicitValidFrom, true);
  assert.equal(iso.explicitValidTo, true);
  assert.equal(iso.validFrom, Date.UTC(2026, 9, 1));
  assert.equal(iso.validTo, Date.UTC(2027, 9, 1));

  const excl = extractTemporalValidity("Pilot price applies from 2026-09-01 before 2026-10-01.", fallback);
  assert.equal(excl.validFrom, Date.UTC(2026, 8, 1));
  assert.equal(excl.validTo, Date.UTC(2026, 9, 1));

  const zh = extractTemporalValidity("新价格政策自2026年10月1日起执行，至2027年1月1日止。", fallback);
  assert.equal(zh.explicitValidFrom, true);
  assert.equal(zh.explicitValidTo, true);
  assert.equal(zh.validFrom, Date.UTC(2026, 9, 1));
  assert.equal(zh.validTo, Date.UTC(2027, 0, 2));

  const none = extractTemporalValidity("General meeting notes with no explicit effective date.", fallback);
  assert.equal(none.explicitValidFrom, false);
  assert.equal(none.explicitValidTo, false);
  assert.equal(none.validFrom, fallback);
  assert.equal(none.validTo, null);

  // Word-boundary regressions (Finding #11): words containing "ending" must NOT trigger validTo.
  for (const text of [
    "Pending 31 December 2026 approval from finance.",
    "Sending 1 October 2026 renewal invoice to customer.",
    "Blending 15 November 2026 targets with Q4 forecast.",
  ]) {
    const res = extractTemporalValidity(text, fallback);
    assert.equal(res.explicitValidTo, false, `Unexpected validTo for: "${text}"`);
    assert.equal(res.validTo, null, `Unexpected validTo for: "${text}"`);
  }
});

test("validIntervalsOverlap detects half-open overlaps accurately (BP68 U.5)", () => {
  const sep1 = Date.UTC(2026, 8, 1);
  const oct1 = Date.UTC(2026, 9, 1);
  const nov1 = Date.UTC(2026, 10, 1);

  assert.equal(validIntervalsOverlap(sep1, oct1, oct1, null), undefined);
  assert.deepEqual(validIntervalsOverlap(sep1, null, oct1, null), { overlapStart: oct1, overlapEnd: null });
  assert.deepEqual(validIntervalsOverlap(sep1, nov1, oct1, null), { overlapStart: oct1, overlapEnd: nov1 });
});
