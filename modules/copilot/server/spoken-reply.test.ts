import assert from "node:assert/strict";
import { test } from "node:test";
import { CALL_AGENT_DEFAULTS } from "@open-workspace/core/call-agent";
import { spokenReplyStream } from "./spoken-reply.ts";

test("one phrase can prepare ahead, and the original public answer is reconstructed once", async t => {
  const prepared: string[] = [];
  const played: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stream = spokenReplyStream(t.signal, async (_run, text, prefix) => {
    prepared.push(text);
    if (prefix) assert.ok(await prefix.completed);
    else await gate;
    played.push(text);
  }, error => assert.fail(String(error)));
  stream.push("r", "Price 3.");
  stream.push("r", "14. ");
  assert.deepEqual(prepared, []);
  stream.push("r", "Blue! Green");
  stream.push("r", "? Red. End.");
  assert.deepEqual(prepared, ["Price 3.14.", "Blue!"]);
  assert.deepEqual(played, []);
  const finished = stream.finish("Price 3.14. Blue! Green? Red. End.");
  release();
  const parts = await finished;
  assert.ok(parts?.prefix && await parts.prefix.completed);
  assert.deepEqual(played, prepared);
  assert.equal(parts.prefix.text + parts.tail, "Price 3.14. Blue! Green? Red. End.");
});

test("a revised or cancelled stream cannot replay a prefix or emit further text", async t => {
  const sent: string[] = [];
  const stream = spokenReplyStream(t.signal, async (_, text) => { sent.push(text); }, error => assert.fail(String(error)));
  stream.push("r", "\u6625\u5929\u767e\u82b1\u76db\u5f00\uff0c");
  stream.push("r", "\u5929\u6c14");
  assert.deepEqual(sent, ["\u6625\u5929\u767e\u82b1\u76db\u5f00\uff0c"]);
  assert.equal(await stream.finish("Revised answer"), undefined);
  stream.push("r", "Unexpected. Next.");
  assert.equal(sent.length, 1);
  const stopped = spokenReplyStream(AbortSignal.abort(), async () => assert.fail(), error => assert.fail(String(error)));
  stopped.push("r", "First. More.");
  assert.equal(await stopped.finish("First. More."), undefined);
});

test("a single sentence stays on the final path and the whole turn retains its length limit", async t => {
  const errors: unknown[] = [];
  const stream = spokenReplyStream(t.signal, async () => assert.fail(), error => errors.push(error));
  stream.push("r", "Five.");
  assert.equal((await stream.finish("Five."))?.tail, "Five.");
  const long = spokenReplyStream(t.signal, async () => assert.fail(), error => errors.push(error));
  long.push("r", "a".repeat(CALL_AGENT_DEFAULTS.sayCharacters + 1));
  assert.equal(errors.length, 1);
});
