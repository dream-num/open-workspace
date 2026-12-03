import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleAnswers } from "./visible-answers.ts";

test("visible source turns share one verification and discard responses invalidated while waiting", async () => {
  const seen: string[] = [], shown: string[] = [], hidden: string[] = [];
  const releases: (() => void)[] = [];
  let onscreen = true;
  const queue = visibleAnswers({
    readable: () => onscreen,
    read: id => new Promise<string>(resolve => {
      const version = seen.length;
      seen.push(id);
      releases.push(() => resolve(id + version));
    }),
    show: (_id, result, speak) => { shown.push(result + (speak ? " spoken" : "")); },
    hide: id => { hidden.push(id); },
  });

  const leaveFirst = queue.watch("first");
  const leaveSecond = queue.watch("second");
  await Promise.resolve();
  queue.finished("first");
  queue.refresh("check");
  assert.deepEqual(seen, ["first"]);
  queue.refresh("invalidate");
  assert.ok(hidden.includes("first") && hidden.includes("second"), "withdraw both displayed and spoken answers before the pending verification finishes");
  queue.refresh("invalidate");
  const checked = queue.refresh("check");
  releases.shift()!();
  await Promise.resolve();
  assert.equal(shown.length, 0);
  assert.equal(seen.length, 2);
  releases.shift()!();
  await Promise.resolve();
  queue.refresh("check"); // A timer during the last read does not requeue the first turn.
  releases.shift()!();
  await checked;
  assert.deepEqual(seen.slice(1).sort(), ["first", "second"]);
  assert.equal(shown.length, 2);
  assert.ok(shown.some(value => value.startsWith("first") && value.endsWith(" spoken")));

  queue.refresh("check");
  await Promise.resolve();
  onscreen = false;
  queue.refresh("hidden");
  leaveFirst();
  leaveSecond();
  releases.shift()!();
  await queue.refresh("check");
  assert.equal(seen.length, 4);
  assert.equal(shown.length, 2);
  assert.ok(hidden.includes("first"));
  assert.ok(hidden.includes("second"));

  onscreen = true;
  const again = queue.watch("first");
  await Promise.resolve();
  const back = queue.refresh("check");
  releases.shift()!();
  await back;
  assert.equal(shown.at(-1), "first4");
  again();
});

test("unmounting one copy of a turn preserves the other, while a refused recheck hides it", async () => {
  let refuse = false;
  const visible: string[] = [], hidden: string[] = [];
  const queue = visibleAnswers({
    readable: () => true,
    read: async id => { if (refuse) throw Error("Unavailable"); return id; },
    show: id => { visible.push(id); },
    hide: id => { hidden.push(id); },
  });
  const leave = queue.watch("one"), leaveAgain = queue.watch("one");
  leave();
  await queue.refresh("check");
  assert.deepEqual(visible, ["one"]);
  assert.deepEqual(hidden, []);
  refuse = true;
  await queue.refresh("check");
  assert.deepEqual(hidden, ["one"]);
  leaveAgain();
  await queue.refresh("check");
  assert.deepEqual(visible, ["one"]);
});
