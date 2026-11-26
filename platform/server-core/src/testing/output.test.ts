import assert from "node:assert/strict";
import { test } from "node:test";
import { captureOutput } from "./output.ts";

test("the contract kit captures console and split stream writes, and restores the streams after a throw", (t) => {
  const { stdout, stderr, value } = captureOutput(t, () => {
    console.log("one");
    console.warn("two");
    process.stdout.write("thr");
    process.stdout.write(Buffer.from("ee"));
    process.stderr.write("four");
    return 5;
  });
  assert.deepEqual({ stdout, stderr, value }, { stdout: "one\nthree", stderr: "two\nfour", value: 5 });
  const out = process.stdout.write;
  const err = process.stderr.write;
  assert.throws(() => captureOutput(t, () => { throw new Error("fixture failed"); }), /fixture failed/);
  assert.equal(process.stdout.write, out);
  assert.equal(process.stderr.write, err);
});
