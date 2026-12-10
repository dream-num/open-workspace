import assert from "node:assert/strict";
import { test } from "node:test";
import { withWebmDuration } from "./webm.ts";

const hex = (text: string) => new Uint8Array(text.replace(/\s+/g, "").match(/../g)!.map((pair) => parseInt(pair, 16)));
const toHex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

// What Chrome's recorder writes first: the EBML header, a Segment of unknown size, and an Info with a timecode scale
// of a millisecond and the muxing and writing applications' names, then the first Cluster.
const EBML = "1a45dfa3 9f 4286810142f7810142f2810442f381084282847765626d428781044285810 2".replace(/\s+/g, "");
const INFO_FIELDS = "2ad7b1830f4240 4d8086436872 6f6d65 5741864368726f6d65";
const CLUSTER = "1f43b675 01ffffffffffffff e78100";
const recorded = (segmentSize = "01ffffffffffffff") => hex(`${EBML} 18538067 ${segmentSize} 1549a966 99 ${INFO_FIELDS} ${CLUSTER}`);

test("a recording gets its length written into the header, and nothing else changes", () => {
  const out = withWebmDuration(recorded(), 3200);
  const expected = `${EBML} 18538067 01ffffffffffffff 1549a966 a4 ${INFO_FIELDS} 4489 88 40a9000000000000 ${CLUSTER}`;
  assert.equal(toHex(out), toHex(hex(expected)));
  assert.equal(new DataView(hex("40a9000000000000").buffer).getFloat64(0), 3200);
});

test("a Segment that states its size states the grown one", () => {
  const body = hex(`1549a966 99 ${INFO_FIELDS} ${CLUSTER}`).length;
  const sized = (size: number) => `01${size.toString(16).padStart(14, "0")}`;
  const out = withWebmDuration(recorded(sized(body)), 1000);
  assert.ok(toHex(out).includes(`18538067${sized(body + 11)}`));
});

test("a length that is already there is corrected in place", () => {
  const withLength = hex(`${EBML} 18538067 01ffffffffffffff 1549a966 a4 ${INFO_FIELDS} 4489 88 0000000000000000 ${CLUSTER}`);
  const out = withWebmDuration(withLength, 1500);
  assert.equal(out.length, withLength.length);
  assert.ok(toHex(out).includes("448988" + "4097700000000000"));
});

test("a file with an index of positions, or one that is not WebM, is left as it is", () => {
  const indexed = hex(`${EBML} 18538067 01ffffffffffffff 114d9b74 80 1549a966 99 ${INFO_FIELDS} ${CLUSTER}`);
  assert.equal(withWebmDuration(indexed, 1000), indexed);
  const other = hex("000000246674797069736f6d0000020069736f6d");
  assert.equal(withWebmDuration(other, 1000), other);
  const empty = new Uint8Array();
  assert.equal(withWebmDuration(empty, 1000), empty);
  assert.equal(withWebmDuration(recorded(), 0).length, recorded().length);
});
