import assert from "node:assert/strict";
import { test } from "node:test";
import type { Caption } from "@open-workspace/core/call-agent";
import { CAPTION_LINES, CAPTION_LINGER_MS, createCaptionStore } from "./captions.ts";

/* The captions the page keeps (MA2): a segment's newer text in its place, a final one never undone, the last lines shown. */

const caption = (id: string, text: string, final = false, participant = "p-ada"): Caption => ({ id, participant, text, final, startAt: 1000 });

test("a segment's newer text takes the place of the older, a final one is not replaced by a partial, and only the last lines stay", () => {
  let clock = 0;
  const store = createCaptionStore(() => clock);
  let told = 0;
  store.subscribe(() => told++);
  store.add(caption("a", "Remind"));
  store.add(caption("a", "Remind the team"));
  assert.deepEqual(store.state().map((each) => each.text), ["Remind the team"]);
  store.add(caption("a", "Remind the team about the review on Friday.", true));
  store.add(caption("a", "Remind the", false));
  assert.deepEqual(store.state().map((each) => [each.text, each.final]), [["Remind the team about the review on Friday.", true]], "a final text stays");
  assert.equal(told, 3, "an unchanged list tells nobody");
  for (const id of ["b", "c", "d"]) store.add(caption(id, id.toUpperCase(), false, "p-" + id));
  assert.equal(store.state().length, CAPTION_LINES);
  assert.deepEqual(store.state().map((each) => each.id), ["b", "c", "d"]);
});

test("a final line goes once it lingered, a line still being spoken stays, and clearing forgets all", () => {
  let clock = 0;
  const store = createCaptionStore(() => clock);
  store.add(caption("a", "Done.", true));
  store.add(caption("b", "Still speak"));
  clock += CAPTION_LINGER_MS - 1;
  store.expire();
  assert.equal(store.state().length, 2);
  clock += 1;
  store.expire();
  assert.deepEqual(store.state().map((each) => each.id), ["b"]);
  store.clear();
  assert.deepEqual(store.state(), []);
});
