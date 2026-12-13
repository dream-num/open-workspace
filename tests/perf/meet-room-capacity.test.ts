import assert from "node:assert/strict";
import { test } from "node:test";
import { receiverLayout, roomCapacity } from "./meet-room-capacity.ts";

test("the 500-person media profiles keep the normal consumer limit and leave room for cross-worker pipes", () => {
  assert.deepEqual(roomCapacity(500, "audio"), { workerCount: 2, singleRouterReceivers: 16, directConsumers: 499 });
  assert.deepEqual(roomCapacity(500, "camera"), { workerCount: 2, singleRouterReceivers: 16, directConsumers: 998 });
  assert.deepEqual(roomCapacity(32, "mixed"), { workerCount: 4, singleRouterReceivers: 16, directConsumers: 94 });
  assert.deepEqual(roomCapacity(500, "two-cameras"), { workerCount: 4, singleRouterReceivers: 16, directConsumers: 1498 });
});

test("a 2000-person room budgets each selected track and a source pipe to every other worker", () => {
  for (const [profile, expected, sources, workers] of [
    ["audio", 1999, 1, 5], ["camera", 3998, 2, 9], ["mixed", 5998, 4, 13], ["allocation", 7996, 4, 17],
  ] as const) {
    const { workerCount, directConsumers } = roomCapacity(2000, profile);
    assert.equal(workerCount, workers);
    assert.equal(directConsumers, expected);
    assert.ok(directConsumers + (workerCount - 1) * sources < workerCount * 500);
  }
});

test("the smallest media rehearsal can place a receiver on every configured worker", () => {
  assert.deepEqual(roomCapacity(4, "two-cameras"), { workerCount: 4, singleRouterReceivers: 1, directConsumers: 10 });
  assert.deepEqual(roomCapacity(2, "audio"), { workerCount: 1, singleRouterReceivers: 1, directConsumers: 1 });
  assert.deepEqual(roomCapacity(4, "audio"), { workerCount: 2, singleRouterReceivers: 2, directConsumers: 3 });
  assert.deepEqual(roomCapacity(4, "camera"), { workerCount: 2, singleRouterReceivers: 2, directConsumers: 6 });
});

test("an exact private placement keeps independent receivers and the existing page size", () => {
  for (const [people, smallHost] of [[4, 1], [32, 2], [150, 2], [500, 1], [500, 2], [2000, 999]]) {
    const local = people - 2 - smallHost;
    const { pageByPerson, browserByPage } = receiverLayout(people, 2, 2, local + "," + smallHost);
    const hosts = pageByPerson.map(page => browserByPage[page]);
    assert.equal(hosts.length, people);
    assert.deepEqual(hosts.slice(0, 4), [-1, -1, 0, 1]);
    assert.equal(hosts.filter(host => host === 0).length, local);
    assert.equal(hosts.filter(host => host === 1).length, smallHost);
    for (const [page, host] of browserByPage.entries()) {
      const seats = pageByPerson.filter(group => group === page).length;
      assert.ok(seats > 0 && seats <= (host === -1 ? 1 : 32));
    }
  }
});

test("the default round-robin preserves the existing receiver and page order", () => {
  for (const publishers of [1, 2]) for (const browsers of [1, 2, 3]) {
    const { pageByPerson, browserByPage } = receiverLayout(500, publishers, browsers);
    for (let person = publishers; person < 500; person++) {
      const host = (person - publishers) % browsers;
      assert.equal(browserByPage[pageByPerson[person]], host);
      assert.equal(pageByPerson[person], publishers + host + browsers * Math.floor((person - publishers) / (32 * browsers)));
    }
  }
  for (const invalid of ["", "498", "496,1", "498,0", "496,2,0", "496,2.0", "496,-2", "49six,2"]) {
    assert.throws(() => receiverLayout(500, 2, 2, invalid), /Receiver counts/);
  }
});
